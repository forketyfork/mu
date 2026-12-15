import { randomUUID } from 'node:crypto';
import { httpError as bad } from './http-error.mjs';
import { mentions } from './store.mjs';

const MAX_TEXT = 2000;
// NUL and the CTCP marker would corrupt the IRC line that carries the message.
// eslint-disable-next-line no-control-regex -- the pattern is about control characters
const IRC_CONTROL = /[\0\x01]/;
// A reminder posted this much after its time says that it is late. A timely one is posted within milliseconds.
export const LATE_AFTER_MS = 60_000;
// The longest wait of one timer. A sleeping Mac does not advance Node's timers, and a delay above 2^31 ms fires at
// once, so Mu looks again at least this often; a reminder due during a sleep goes out within this long of the wake.
// It is also the wait before a failed delivery is tried again.
export const RECHECK_MS = 60_000;

/** @typedef {{ now: () => number, setTimeout: (callback: () => void, ms: number) => any, clearTimeout: (timer: any) => void }} Clock */
/** @type {Clock} */
export const systemClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer),
};

/**
 * @typedef {{ id: string, dueAt: string, zone: string, conversationId: string, agentId: string, text: string,
 *   recurrence?: ReminderRecurrence, createdBy: string, createdAt: string, cancelledAt?: string, cancelledBy?: string }} Reminder
 */
/** @typedef {'daily' | 'weekdays'} ReminderRecurrence */

// A one-shot uses reminder:<id>; a series adds its scheduled time. Unique IDs make retries idempotent while letting
// every occurrence in a series post.
export const transportIdOf = (id, occurrenceAt = null) =>
  occurrenceAt === null ? `reminder:${id}` : `reminder:${id}:${occurrenceAt}`;

const pad = (value, length = 2) => String(value).padStart(length, '0');
const offsetText = (minutes) =>
  `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;

// The wall-clock fields of an instant in an IANA zone.
function zoneFields(ms, zone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(ms)
      .map(({ type, value }) => [type, Number(value)]),
  );
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}
const zoneOffsetMinutes = (ms, zone) => {
  const f = zoneFields(ms, zone);
  return Math.round(
    (Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - Math.floor(ms / 1000) * 1000) / 60_000,
  );
};
// The zone's own spelling, such as Europe/Berlin for europe/berlin, or null for a name that is no zone.
const canonicalZone = (zone) => {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
};

const fixedOffsetMinutes = (zone) => {
  if (zone === 'UTC') return 0;
  const fixed = /^([+-])(\d{2}):(\d{2})$/.exec(zone);
  if (!fixed) return null;
  return (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3]));
};

const localFields = (ms, zone) => {
  const fixed = fixedOffsetMinutes(zone);
  if (fixed !== null) {
    const local = new Date(ms + fixed * 60_000);
    return {
      year: local.getUTCFullYear(),
      month: local.getUTCMonth() + 1,
      day: local.getUTCDate(),
      hour: local.getUTCHours(),
      minute: local.getUTCMinutes(),
      second: local.getUTCSeconds(),
      millisecond: local.getUTCMilliseconds(),
    };
  }
  return { ...zoneFields(ms, zone), millisecond: ((ms % 1000) + 1000) % 1000 };
};

const localCandidates = (fields, zone) => {
  const local = new Date(0);
  local.setUTCFullYear(fields.year, fields.month - 1, fields.day);
  local.setUTCHours(fields.hour, fields.minute, fields.second, fields.millisecond);
  const wallTime = local.getTime();
  const fixed = fixedOffsetMinutes(zone);
  if (fixed !== null) return [wallTime - fixed * 60_000];
  return [
    ...new Set(
      [wallTime - 86_400_000, wallTime + 86_400_000].map((probe) => wallTime - zoneOffsetMinutes(probe, zone) * 60_000),
    ),
  ]
    .filter((candidate) => {
      const actual = localFields(candidate, zone);
      return ['year', 'month', 'day', 'hour', 'minute', 'second', 'millisecond'].every(
        (key) => actual[key] === fields[key],
      );
    })
    .sort((a, b) => a - b);
};

const nextDate = ({ year, month, day }) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day + 1);
  date.setUTCHours(0, 0, 0, 0);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
};

const weekdayOf = ({ year, month, day }) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCDay();
};

/**
 * Finds the next local wall-clock occurrence after `now`. A skipped clock time is omitted; a repeated time uses its
 * first instant. Starting from today's local date also skips any other occurrences missed while Mu was down.
 * @param {string} dueAt
 * @param {string} zone
 * @param {ReminderRecurrence} recurrence
 * @param {number} now
 */
export function nextOccurrence(dueAt, zone, recurrence, now) {
  const scheduled = localFields(Date.parse(dueAt), zone);
  const dueDate = { year: scheduled.year, month: scheduled.month, day: scheduled.day };
  const todayFields = localFields(now, zone);
  const today = { year: todayFields.year, month: todayFields.month, day: todayFields.day };
  const sameOrEarlier =
    today.year < dueDate.year ||
    (today.year === dueDate.year &&
      (today.month < dueDate.month || (today.month === dueDate.month && today.day <= dueDate.day)));
  let date = sameOrEarlier ? nextDate(dueDate) : today;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const weekday = weekdayOf(date);
    if (recurrence === 'daily' || (recurrence === 'weekdays' && weekday > 0 && weekday < 6)) {
      const [candidate] = localCandidates(
        {
          ...date,
          hour: scheduled.hour,
          minute: scheduled.minute,
          second: scheduled.second,
          millisecond: scheduled.millisecond,
        },
        zone,
      );
      if (candidate !== undefined && candidate > now) return new Date(candidate).toISOString();
    }
    date = nextDate(date);
  }
  throw new RangeError(`Could not find the next ${recurrence} reminder occurrence in ${zone}`);
}

const TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:\s*(Z|[+-]\d{2}:?\d{2})|\s+(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+))$/;
const TIME_HELP =
  'Give the time as YYYY-MM-DDTHH:MM with an offset or Z (2026-12-07T20:40+01:00) or with an IANA zone (2026-12-07 20:40 Europe/Berlin)';

// An absolute time with an explicit offset or IANA zone; zone abbreviations such as CET are ambiguous and refused.
// Returns the instant and the zone it was given in, which is how Mu shows it again.
export function parseTime(value) {
  if (typeof value !== 'string') throw bad(`at must be a string. ${TIME_HELP}`);
  const match = TIME.exec(value.trim());
  if (!match) throw bad(`Cannot read the time ${JSON.stringify(value)}. ${TIME_HELP}`);
  const [, year, month, day, hour, minute, second = '0', fraction = '', offset, named] = match;
  const milliseconds = Number(fraction.padEnd(3, '0'));
  const fields = [year, month, day, hour, minute, second].map(Number);
  const [y, mo, d, h, mi, s] = fields;
  const local = Date.UTC(y, mo - 1, d, h, mi, s, milliseconds);
  const check = new Date(local);
  if (
    mo < 1 ||
    mo > 12 ||
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d
  )
    throw bad(`${JSON.stringify(value)} is not a valid date and time`);
  if (offset !== undefined) {
    if (offset === 'Z') return { dueAt: new Date(local).toISOString(), zone: 'UTC' };
    const [, sign, hours, minutes] = /** @type {RegExpExecArray} */ (/^([+-])(\d{2}):?(\d{2})$/.exec(offset));
    const total = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
    if (Number(hours) > 14 || Number(minutes) > 59) throw bad(`${offset} is not a valid UTC offset`);
    return { dueAt: new Date(local - total * 60_000).toISOString(), zone: offsetText(total) };
  }
  if (named === 'UTC') return { dueAt: new Date(local).toISOString(), zone: 'UTC' };
  const zone = canonicalZone(named);
  if (!zone) throw bad(`Unknown time zone ${named}. ${TIME_HELP}`);
  // The zone's offset a day either side covers both offsets of a change; a wall-clock time can map to none of them
  // (skipped by a change to summer time) or to both (repeated by the change back).
  const candidates = localCandidates(
    { year: y, month: mo, day: d, hour: h, minute: mi, second: s, millisecond: milliseconds },
    zone,
  );
  if (!candidates.length) throw bad(`${value.trim()} does not exist: the clocks of ${zone} skip it`);
  if (candidates.length > 1)
    throw bad(`${value.trim()} happens twice in ${zone}, when its clocks go back; give the UTC offset instead`);
  return { dueAt: new Date(candidates[0]).toISOString(), zone: zone === 'Etc/UTC' ? 'UTC' : zone };
}

// The time in the zone it was given in, with that zone: "2026-12-07 20:40 +01:00", "2026-12-07 20:40 Europe/Berlin
// (UTC+01:00)" or "2026-12-07 19:40 UTC".
export function formatTime(dueAt, zone) {
  const ms = Date.parse(dueAt);
  const fixed = /^([+-])(\d{2}):(\d{2})$/.exec(zone);
  const offset =
    zone === 'UTC'
      ? 0
      : fixed
        ? (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3]))
        : zoneOffsetMinutes(ms, zone);
  const local = new Date(ms + offset * 60_000);
  const seconds = local.getUTCSeconds() ? `:${pad(local.getUTCSeconds())}` : '';
  const clock = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())} ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}${seconds}`;
  if (zone === 'UTC') return `${clock} UTC`;
  if (fixed) return `${clock} ${zone}`;
  return `${clock} ${zone} (UTC${offsetText(offset)})`;
}

// "3 d 4 h", "2 h 13 min", "5 min"; under a minute is "less than a minute".
export function formatDelay(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  const days = Math.floor(minutes / 1440),
    hours = Math.floor((minutes % 1440) / 60),
    rest = minutes % 60;
  if (days) return hours ? `${days} d ${hours} h` : `${days} d`;
  if (hours) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  return `${rest} min`;
}

/**
 * Reminders: a message that Mu posts at a given time in a conversation, mentioning an agent so that it wakes.
 * See "Reminders" in docs/architecture.md.
 * @param {{ store: import('./store.mjs').Store, chat: any, clock?: Clock, log?: (text: string) => void }} options
 */
export function createReminders({ store, chat, clock = systemClock, log = (text) => console.error(text) }) {
  store.db.exec('CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const read = (row) => /** @type {Reminder} */ (JSON.parse(/** @type {string} */ (row.data)));
  const delivering = new Set();
  let timer = null,
    stopped = true,
    pass = Promise.resolve();
  // `due` is the time as people read it; `at` is the same time in the form that `create` and `update` accept.
  const show = (reminder) => ({
    ...reminder,
    due: formatTime(reminder.dueAt, reminder.zone),
    at: formatTime(reminder.dueAt, reminder.zone).replace(/ \(UTC[^)]*\)$/, ''),
  });
  /** @returns {Reminder[]} */
  const pending = () => {
    reconcileDelivered();
    return store.db
      .prepare(
        "SELECT r.data FROM reminders r WHERE json_extract(r.data,'$.cancelledAt') IS NULL AND (json_extract(r.data,'$.recurrence') IN ('daily','weekdays') OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.transport_id='reminder:' || r.id)) ORDER BY json_extract(r.data,'$.dueAt'), r.rowid",
      )
      .all()
      .map(read);
  };
  const stored = (id) => {
    const row = store.db.prepare('SELECT data FROM reminders WHERE id=?').get(id);
    return row ? read(row) : null;
  };
  const deliveredAs = (id) => {
    const row = store.db.prepare('SELECT id FROM messages WHERE transport_id=?').get(id);
    return row ? Number(row.id) : null;
  };
  const occurrenceDeliveredAs = (reminder) =>
    deliveredAs(transportIdOf(reminder.id, reminder.recurrence ? reminder.dueAt : null));
  const persist = (reminder) => {
    store.db.prepare('UPDATE reminders SET data=? WHERE id=?').run(JSON.stringify(reminder), reminder.id);
    store.changed(['reminders', reminder.id]);
  };
  const advance = (reminder, now) => {
    const changed = { ...reminder, dueAt: nextOccurrence(reminder.dueAt, reminder.zone, reminder.recurrence, now) };
    persist(changed);
    return changed;
  };
  const reconcileDelivered = () => {
    const rows = store.db
      .prepare("SELECT data FROM reminders WHERE json_extract(data,'$.recurrence') IN ('daily','weekdays')")
      .all();
    for (const row of rows) {
      const reminder = read(row);
      if (reminder.cancelledAt || delivering.has(reminder.id) || occurrenceDeliveredAs(reminder) === null) continue;
      advance(reminder, clock.now());
    }
  };
  const list = () => pending().map(show);
  const find = (id) => {
    reconcileDelivered();
    const reminder = stored(id);
    return reminder && !reminder.cancelledAt && (reminder.recurrence || occurrenceDeliveredAs(reminder) === null)
      ? show(reminder)
      : null;
  };
  // Waiting and the focus list belong to the lead in the same way; see the team-lead skill.
  const lead = (from) => {
    if (store.agent(from)?.role !== 'lead') throw bad('Only the team lead sets reminders', 403);
  };
  // The user, who sees every reminder on the dashboard, changes and cancels them as the lead does.
  const manager = (from) => {
    if (from !== 'user' && store.agent(from)?.role !== 'lead')
      throw bad('Only the team lead or the user changes and cancels reminders', 403);
  };

  // Due reminders that the last pass could not post, because a send failed or the chat was disconnected. They wait
  // RECHECK_MS, or for the chat to connect, instead of being tried again at once.
  let failed = new Set();
  const arm = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    if (stopped) return;
    const now = clock.now();
    // Every pending reminder counts: one that waits for its retry must not hold back one due sooner.
    const delays = pending().map((reminder) => {
      const wait = Date.parse(reminder.dueAt) - now;
      return wait <= 0 && failed.has(reminder.id) ? RECHECK_MS : Math.min(Math.max(wait, 0), RECHECK_MS);
    });
    if (!delays.length) return;
    const delay = Math.min(...delays);
    timer = clock.setTimeout(() => {
      timer = null;
      void deliverDue();
    }, delay);
  };

  /** @param {Reminder} reminder */
  const messageOf = (reminder, now) => {
    const target = store.agent(reminder.agentId);
    // A retired agent never runs a turn, so a mention would wake nobody; the agent that set the reminder gets it instead.
    const retired = target?.status === 'stopped';
    const head = retired
      ? `@${reminder.createdBy} Reminder for \`${reminder.agentId}\`, which is retired, so it was not woken: ${reminder.text}`
      : `@${reminder.agentId} ${reminder.text}`;
    const late = now - Date.parse(reminder.dueAt);
    const note =
      late >= LATE_AFTER_MS
        ? ` It is ${formatDelay(late)} late: Mu was not running, or could not post, at that time.`
        : '';
    return `${head}\n\nReminder \`${reminder.id}\` set by \`${reminder.createdBy}\` for ${formatTime(reminder.dueAt, reminder.zone)}.${note}`;
  };

  const runPass = async () => {
    if (stopped) return;
    const now = clock.now();
    const due = pending().filter((reminder) => Date.parse(reminder.dueAt) <= now);
    if (!chat.state.connected) {
      failed = new Set(due.map((reminder) => reminder.id));
      return;
    }
    const failures = new Set();
    for (const reminder of due) {
      if (stopped) return;
      // A reminder cancelled, delivered or moved to a later time since the pass began is skipped; one edited since
      // is posted as it is now, since an edit never runs while its post is in progress.
      const current = find(reminder.id);
      if (!current || Date.parse(current.dueAt) > clock.now()) continue;
      delivering.add(reminder.id);
      let delivered;
      try {
        await chat.send('system', messageOf(current, clock.now()), current.conversationId, {
          transportId: transportIdOf(reminder.id, current.recurrence ? current.dueAt : null),
        });
        delivered = true;
      } catch (error) {
        delivered = occurrenceDeliveredAs(current) !== null;
        if (!delivered) {
          failures.add(reminder.id);
          log(
            `Reminder ${reminder.id} could not be posted in ${reminder.conversationId}: ${error.message}. Unless its message was recorded, Mu tries again.`,
          );
        }
      } finally {
        delivering.delete(reminder.id);
      }
      if (stopped) return;
      if (current.recurrence && delivered) advance(current, clock.now());
      else store.changed(['reminders', reminder.id]);
    }
    failed = failures;
  };
  // Passes run one after another, so a reminder is never posted by two at once.
  const deliverDue = () => {
    pass = pass
      .then(async () => {
        await runPass();
        arm();
      })
      .catch((error) => log(`Reminder delivery failed: ${error.stack || error.message}`));
    return pass;
  };

  const checkedText = (value) => {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_TEXT)
      throw bad(`text must contain 1–${MAX_TEXT} characters`);
    const text = value.trim();
    if (IRC_CONTROL.test(text)) throw bad('text cannot contain IRC control delimiters');
    if (mentions(text).length)
      throw bad('The text cannot mention anyone; the reminder mentions the agent you name, and only that agent');
    return text;
  };
  const checkedTime = (value) => {
    const { dueAt, zone } = parseTime(value);
    if (Date.parse(dueAt) <= clock.now()) throw bad(`${formatTime(dueAt, zone)} has already passed`);
    return { dueAt, zone };
  };
  // The agent to mention: registered, in the conversation, and still taking turns.
  const checkedAgent = (agentId, conversation) => {
    if (typeof agentId !== 'string' || !agentId) throw bad('agentId must name the agent to mention');
    const agent = store.agent(agentId);
    if (!agent) throw bad(`Unknown agent @${agentId}; register the agent first`);
    if (!conversation.members.includes(agent.id))
      throw bad(`@${agent.id} is not in ${conversation.id}; invite the agent to the room first`);
    if (agent.status === 'stopped') throw bad(`@${agent.id} is retired and runs no more turns`);
    return agent.id;
  };
  const checkedFields = (input, allowed) => {
    for (const key of Object.keys(input)) if (!allowed.includes(key)) throw bad(`Unknown reminder field ${key}`);
  };
  /** @param {unknown} value @returns {ReminderRecurrence | null | undefined} */
  const checkedRecurrence = (value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (value === 'daily' || value === 'weekdays') return value;
    throw bad('recurrence must be daily or weekdays');
  };

  const create = (input, from) => {
    lead(from);
    checkedFields(input, ['from', 'at', 'conversationId', 'agentId', 'text', 'recurrence']);
    const { dueAt, zone } = checkedTime(input.at);
    const recurrence = checkedRecurrence(input.recurrence);
    if (typeof input.conversationId !== 'string') throw bad('conversationId must name a conversation');
    const conversation = store.conversation(input.conversationId);
    if (!conversation) throw bad(`Unknown conversation ${input.conversationId}`, 404);
    if (!conversation.members.includes(from)) throw bad(`@${from} is not a member of ${conversation.id}`, 403);
    const agentId = checkedAgent(input.agentId, conversation);
    const text = checkedText(input.text);
    /** @type {Reminder} */
    const reminder = {
      id: `rem-${randomUUID().slice(0, 8)}`,
      dueAt,
      zone,
      conversationId: conversation.id,
      agentId,
      text,
      createdBy: from,
      createdAt: new Date(clock.now()).toISOString(),
      ...(recurrence ? { recurrence } : {}),
    };
    store.db.prepare('INSERT INTO reminders (id,data) VALUES (?,?)').run(reminder.id, JSON.stringify(reminder));
    store.changed(['reminders', reminder.id]);
    arm();
    return show(reminder);
  };

  // A one-shot reminder that was delivered, or any reminder being posted, cannot be edited or cancelled. Everything
  // between this check and the write is synchronous, so a pass cannot post the reminder in between.
  const pendingOrRefuse = (id) => {
    reconcileDelivered();
    const reminder = stored(id);
    if (!reminder) throw bad(`Unknown reminder ${id}`, 404);
    if (reminder.cancelledAt) throw bad(`Reminder ${id} was cancelled at ${reminder.cancelledAt}`, 409);
    const messageId = occurrenceDeliveredAs(reminder);
    if (!reminder.recurrence && messageId !== null)
      throw bad(`Reminder ${id} was already delivered as message #${messageId}`, 409);
    if (delivering.has(id)) throw bad(`Reminder ${id} is being posted now`, 409);
    return reminder;
  };

  const cancel = (id, from) => {
    manager(from);
    const reminder = pendingOrRefuse(id);
    const cancelled = { ...reminder, cancelledAt: new Date(clock.now()).toISOString(), cancelledBy: from };
    store.db.prepare('UPDATE reminders SET data=? WHERE id=?').run(JSON.stringify(cancelled), id);
    store.changed(['reminders', id]);
    arm();
    return show(cancelled);
  };

  // Changes the time, the text or the agent of a pending reminder, with the checks of `create`. The conversation
  // stays: a reminder meant for another one is cancelled and set again.
  const update = (id, input, from) => {
    manager(from);
    checkedFields(input, ['from', 'at', 'agentId', 'text', 'recurrence']);
    if (
      input.at === undefined &&
      input.agentId === undefined &&
      input.text === undefined &&
      input.recurrence === undefined
    )
      throw bad('Give at least one of at, agentId, text and recurrence to change');
    const reminder = pendingOrRefuse(id);
    const changed = { ...reminder };
    if (input.at !== undefined) Object.assign(changed, checkedTime(input.at));
    if (input.agentId !== undefined) {
      const conversation = store.conversation(reminder.conversationId);
      if (!conversation) throw bad(`Unknown conversation ${reminder.conversationId}`, 404);
      changed.agentId = checkedAgent(input.agentId, conversation);
    }
    if (input.text !== undefined) changed.text = checkedText(input.text);
    if (input.recurrence !== undefined) {
      const recurrence = checkedRecurrence(input.recurrence);
      if (recurrence === null) delete changed.recurrence;
      else if (recurrence !== undefined) changed.recurrence = recurrence;
    }
    persist(changed);
    arm();
    return show(changed);
  };

  // An agent reads the reminders of its own conversations; the user reads all of them.
  const visibleTo = (caller) =>
    list().filter(
      (reminder) => caller === 'user' || store.conversation(reminder.conversationId)?.members.includes(caller),
    );

  const onChat = () => {
    if (!stopped && chat.state.connected && pending().some((reminder) => Date.parse(reminder.dueAt) <= clock.now()))
      void deliverDue();
  };

  const handle = async ({ request, response, pathname, body, send, actor }) => {
    const match = pathname.match(/^\/api\/reminders(?:\/(rem-[a-f0-9]{8}))?$/);
    if (!match) return false;
    const [, id] = match;
    if (request.method === 'GET' && !id) {
      send(response, 200, visibleTo(request.caller));
      return true;
    }
    if (request.method === 'POST' && !id) {
      const input = await body(request);
      send(response, 201, create(input, actor(request, input)));
      return true;
    }
    if (request.method === 'PATCH' && id) {
      const input = await body(request);
      send(response, 200, update(id, input, actor(request, input)));
      return true;
    }
    if (request.method === 'DELETE' && id) {
      const input = await body(request);
      send(response, 200, cancel(id, actor(request, input)));
      return true;
    }
    throw bad('Unsupported reminder operation', 405);
  };

  return {
    list,
    find,
    create,
    update,
    cancel,
    handle,
    deliverDue,
    // Resolves once the passes started so far have ended.
    settled: () => pass,
    // Delivers what fell due while Mu was not running, then waits for the next one.
    start() {
      stopped = false;
      chat.on('change', onChat);
      return deliverDue();
    },
    // Resolves once a pass in progress has ended; a send it waits on ends when the chat closes.
    stop() {
      stopped = true;
      chat.off('change', onChat);
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      return pass;
    },
  };
}
