import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createApp, ROOT } from '../src/server.mjs';
import { main } from '../src/cli.mjs';
import { RECHECK_MS, formatDelay, formatTime, nextOccurrence, parseTime, transportIdOf } from '../src/reminders.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, listenLocal, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { createdAt, fixture, initialState } from './ui-fixture.mjs';

const START = Date.parse('2026-12-07T12:00:00Z');
const MINUTE = 60_000,
  HOUR = 60 * MINUTE;
const utc = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

// Timers fire only when the test moves the clock past them.
function fakeClock(start = START) {
  let now = start;
  const timers = new Set();
  return {
    now: () => now,
    setTimeout(callback, ms) {
      const timer = { at: now + ms, callback };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
    },
    timers,
    // Moves the clock without firing anything, as time passes while Mu is not running.
    jump(ms) {
      now += ms;
    },
    // Moves the clock to each timer that falls due on the way, fires it, and waits for the reminder pass it starts.
    async advance(ms, reminders) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.callback();
        await reminders.settled();
      }
      now = target;
    },
  };
}

// Records a message under the transport ID that the sender gives, as the IRC chat does.
class FakeChat extends EventEmitter {
  constructor(options, { send = null } = {}) {
    super();
    this.options = options;
    this.state = { connected: true };
    this.override = send;
    this.cut = new Set();
  }
  async start() {}
  async connect() {}
  // Like the IRC chat, closing fails the sends that wait for their confirmation.
  close() {
    for (const cut of this.cut) cut(new Error('IRC connection shutting down'));
  }
  // A send that never finishes on its own.
  hang() {
    return new Promise((resolve, reject) => this.cut.add(reject));
  }
  async syncConversation() {}
  async send(from, text, conversationId, meta = {}) {
    const record = () =>
      this.options.onMessage(meta.transportId ?? crypto.randomUUID(), from, text, conversationId, meta);
    return this.override ? this.override(record, { from, text, conversationId, chat: this }) : record();
  }
}

async function start(t, { dataDir, home, clock, send = null }) {
  const port = await freePort();
  const app = await createApp({
    home,
    port,
    dataDir,
    clock,
    chatFactory: (options) => new FakeChat(options, { send }),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  await app.reminders.settled();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  t.after(close);
  const as = (headers) => async (method, path, data) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const user = as(userHeaders(app));
  const turn = (id) => as({ 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue(id)}` });
  return { app, port, user, lead: turn('lead'), worker: turn('worker'), close };
}

async function team(t, options = {}) {
  const dataDir = await shortTempDir(t, 'reminders');
  const home = await temporaryMuHome(t);
  const clock = options.clock ?? fakeClock();
  const running = await start(t, { dataDir, home, clock, send: options.send });
  const { user } = running;
  const made = await user('POST', '/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const room = await user('POST', '/api/conversations', {
    kind: 'room',
    id: 'work',
    name: 'Work',
    from: 'lead',
    members: [],
  });
  assert.equal(room.status, 201, JSON.stringify(room.body));
  for (const id of ['worker', 'outsider'])
    assert.equal(
      (
        await user('POST', '/api/agents', {
          id,
          role: 'worker',
          adapter: 'manual',
          cwd: ROOT,
          task: '',
          ...(id === 'worker' ? { conversationId: 'work', from: 'lead' } : {}),
        })
      ).status,
      201,
    );
  return { ...running, dataDir, home, clock, restart: (send = null) => start(t, { dataDir, home, clock, send }) };
}

const reminderMessages = (app) => app.store.messages(1000, 'work').filter((message) => message.from === 'system');
const remind = (lead, at, extra = {}) =>
  lead('POST', '/api/reminders', {
    at,
    conversationId: 'work',
    agentId: 'worker',
    text: 'The package is seven days old now; publish the update.',
    ...extra,
  });

test('a reminder posts as Mu at its time, mentions the agent, and wakes it', async (t) => {
  const { app, lead, worker, user, clock } = await team(t);
  const created = await remind(lead, '2026-12-07T20:40+01:00');
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.id, /^rem-[a-f0-9]{8}$/);
  assert.equal(created.body.dueAt, '2026-12-07T19:40:00.000Z');
  assert.equal(created.body.due, '2026-12-07 20:40 +01:00');
  assert.deepEqual(
    (await worker('GET', '/api/reminders')).body.map((reminder) => reminder.id),
    [created.body.id],
  );
  assert.deepEqual(
    (await user('GET', '/api/state')).body.reminders.map((reminder) => reminder.id),
    [created.body.id],
  );

  await clock.advance(7 * HOUR + 40 * MINUTE - 1, app.reminders);
  assert.deepEqual(reminderMessages(app), [], 'nothing is posted before the time');

  await clock.advance(1, app.reminders);
  const [message, ...more] = reminderMessages(app);
  assert.deepEqual(more, []);
  assert.equal(message.from, 'system');
  assert.deepEqual(message.mentions, ['worker']);
  assert.equal(
    message.text,
    `@worker The package is seven days old now; publish the update.\n\nReminder \`${created.body.id}\` set by \`lead\` for 2026-12-07 20:40 +01:00.`,
  );
  assert.deepEqual(
    app.store.inbox('worker').map((item) => item.id),
    [message.id],
  );
  assert.deepEqual(app.store.inbox('lead'), [], 'the lead is named in a code span and not woken');
  assert.deepEqual((await lead('GET', '/api/reminders')).body, []);
  assert.equal((await lead('DELETE', `/api/reminders/${created.body.id}`, {})).status, 409);
});

test('a reminder that fell due while Mu was down is posted once at the next start, saying how late it is', async (t) => {
  const first = await team(t);
  const created = await remind(first.lead, utc(START + 10 * MINUTE));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await first.close();

  first.clock.jump(3 * HOUR);
  const second = await first.restart();
  const [message, ...more] = reminderMessages(second.app);
  assert.deepEqual(more, []);
  assert.match(message.text, /^@worker The package/);
  assert.match(
    message.text,
    /for 2026-12-07 12:10 UTC\. It is 2 h 50 min late: Mu was not running, or could not post, at that time\.$/,
  );
  assert.deepEqual((await second.lead('GET', '/api/reminders')).body, []);
  await second.close();

  const third = await first.restart();
  await first.clock.advance(HOUR, third.app.reminders);
  assert.equal(reminderMessages(third.app).length, 1, 'a later start does not post it again');
});

test('a daily series posts each occurrence once, advances its due time, and stops when cancelled', async (t) => {
  const { app, lead, clock } = await team(t);
  const created = await remind(lead, utc(START + MINUTE), { recurrence: 'daily' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.recurrence, 'daily');

  await clock.advance(MINUTE, app.reminders);
  assert.equal(reminderMessages(app).length, 1);
  assert.deepEqual(
    (await lead('GET', '/api/reminders')).body.map(({ dueAt, recurrence }) => [dueAt, recurrence]),
    [['2026-12-08T12:01:00.000Z', 'daily']],
  );
  assert.equal(
    app.store.db
      .prepare('SELECT transport_id FROM messages WHERE transport_id=?')
      .get(transportIdOf(created.body.id, created.body.dueAt)).transport_id,
    transportIdOf(created.body.id, created.body.dueAt),
  );

  clock.jump(24 * HOUR);
  await app.reminders.deliverDue();
  assert.equal(reminderMessages(app).length, 2);
  const messages = app.store.db
    .prepare("SELECT transport_id FROM messages WHERE transport_id LIKE 'reminder:' || ? || ':%' ORDER BY id")
    .all(created.body.id)
    .map(({ transport_id }) => transport_id);
  assert.deepEqual(messages, [
    transportIdOf(created.body.id, created.body.dueAt),
    transportIdOf(created.body.id, '2026-12-08T12:01:00.000Z'),
  ]);

  const cancelled = await lead('DELETE', `/api/reminders/${created.body.id}`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.recurrence, 'daily');
  clock.jump(3 * 24 * HOUR);
  assert.equal(reminderMessages(app).length, 2, 'cancelling stops later occurrences');
  assert.deepEqual((await lead('GET', '/api/reminders')).body, []);
});

test('a series catches up one missed occurrence and skips the rest after downtime', async (t) => {
  const first = await team(t);
  await remind(first.lead, utc(START + MINUTE), { recurrence: 'daily' });
  await first.close();
  first.clock.jump(3 * 24 * HOUR + HOUR);

  const resumed = await first.restart();
  assert.equal(reminderMessages(resumed.app).length, 1);
  assert.match(reminderMessages(resumed.app)[0].text, /for 2026-12-07 12:01 UTC\. It is 3 d late/);
  assert.deepEqual(
    (await resumed.lead('GET', '/api/reminders')).body.map(({ dueAt }) => dueAt),
    ['2026-12-11T12:01:00.000Z'],
  );
  first.clock.jump(4 * 24 * HOUR);
  await resumed.app.reminders.deliverDue();
  assert.equal(reminderMessages(resumed.app).length, 2, 'only the next scheduled occurrence follows the catch-up');
  assert.deepEqual(
    (await resumed.lead('GET', '/api/reminders')).body.map(({ dueAt }) => dueAt),
    ['2026-12-15T12:01:00.000Z'],
  );
});

test('a recorded series occurrence is reconciled after a crash before its due time advances', async (t) => {
  const first = await team(t);
  const created = await remind(first.lead, utc(START + MINUTE), { recurrence: 'daily' });
  first.clock.jump(MINUTE);
  first.app.store.addMessage(
    transportIdOf(created.body.id, created.body.dueAt),
    'system',
    'The occurrence was recorded before the process stopped.',
    'work',
  );
  await first.close();

  const resumed = await first.restart();
  assert.equal(reminderMessages(resumed.app).length, 1, 'Mu does not post the recorded occurrence again');
  assert.deepEqual(
    (await resumed.lead('GET', '/api/reminders')).body.map(({ dueAt }) => dueAt),
    ['2026-12-08T12:01:00.000Z'],
  );
});

test('a recurrence can be changed or cleared, and rejects unsupported rules', async (t) => {
  const { lead, worker, user } = await team(t);
  const created = await remind(lead, utc(START + HOUR), { recurrence: 'daily' });
  assert.equal(created.status, 201);
  assert.equal((await remind(lead, utc(START + HOUR), { recurrence: 'hourly' })).status, 400);
  assert.equal((await worker('PATCH', `/api/reminders/${created.body.id}`, { recurrence: 'weekdays' })).status, 403);
  assert.equal((await user('PATCH', `/api/reminders/${created.body.id}`, { recurrence: 'hourly' })).status, 400);
  const weekdays = await user('PATCH', `/api/reminders/${created.body.id}`, { recurrence: 'weekdays' });
  assert.equal(weekdays.status, 200);
  assert.equal(weekdays.body.recurrence, 'weekdays');
  const once = await user('PATCH', `/api/reminders/${created.body.id}`, { recurrence: null });
  assert.equal(once.status, 200);
  assert.equal(Object.hasOwn(once.body, 'recurrence'), false);
});

test('a delivery that the process did not see finish is never posted twice, across a restart too', async (t) => {
  // The message is recorded, but the send then fails, as when the confirmation is lost or the process dies.
  let attempts = 0;
  const lost = async (record) => {
    attempts += 1;
    record();
    throw new Error('IRC did not confirm the complete message');
  };
  const first = await team(t, { send: lost });
  const created = await remind(first.lead, utc(START + MINUTE));
  await first.clock.advance(MINUTE, first.app.reminders);
  await first.clock.advance(3 * RECHECK_MS, first.app.reminders);
  assert.equal(attempts, 1);
  assert.equal(reminderMessages(first.app).length, 1);
  assert.deepEqual((await first.lead('GET', '/api/reminders')).body, []);
  await first.close();

  const second = await first.restart();
  await first.clock.advance(HOUR, second.app.reminders);
  const messages = reminderMessages(second.app);
  assert.equal(messages.length, 1);
  assert.equal(
    second.app.store.db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE transport_id=?')
      .get(transportIdOf(created.body.id)).n,
    1,
  );
});

test('a send that fails before anything is recorded is tried again, and a crash mid-send is completed by the next start', async (t) => {
  let fail = true;
  const flaky = async (record) => {
    if (fail) throw new Error('IRC is disconnected');
    return record();
  };
  const first = await team(t, { send: flaky });
  await remind(first.lead, utc(START + MINUTE));
  await first.clock.advance(MINUTE, first.app.reminders);
  assert.equal(reminderMessages(first.app).length, 0);
  assert.equal((await first.lead('GET', '/api/reminders')).body.length, 1, 'it stays pending');
  fail = false;
  await first.clock.advance(RECHECK_MS, first.app.reminders);
  assert.equal(reminderMessages(first.app).length, 1);
  assert.match(reminderMessages(first.app)[0].text, /It is 1 min late/);

  // The service shuts down while a post waits for its confirmation.
  await remind(first.lead, utc(START + 10 * MINUTE));
  let hung = 0;
  const chat = /** @type {any} */ (first.app.chat);
  chat.override = () => {
    hung += 1;
    return chat.hang();
  };
  await first.clock.advance(8 * MINUTE - 1, first.app.reminders);
  assert.equal(hung, 0);
  await first.clock.advance(1, { settled: () => new Promise((resolve) => setImmediate(resolve)) });
  assert.equal(hung, 1);
  await first.close();
  const second = await first.restart();
  const messages = reminderMessages(second.app);
  assert.equal(messages.length, 2);
  assert.doesNotMatch(messages[1].text, /late/);
  assert.deepEqual((await second.lead('GET', '/api/reminders')).body, []);
});

test('a reminder waits while the chat is disconnected and goes out when it connects', async (t) => {
  const { app, lead, clock } = await team(t);
  await remind(lead, utc(START + MINUTE));
  app.chat.state.connected = false;
  await clock.advance(5 * MINUTE, app.reminders);
  assert.equal(reminderMessages(app).length, 0);
  app.chat.state.connected = true;
  app.chat.emit('change');
  await app.reminders.settled();
  const [message] = reminderMessages(app);
  assert.match(message.text, /It is 4 min late/);
});

test('a cancelled reminder is never posted', async (t) => {
  const { app, lead, worker, user, clock } = await team(t);
  const created = await remind(lead, utc(START + HOUR));
  assert.equal((await worker('DELETE', `/api/reminders/${created.body.id}`, {})).status, 403);
  const cancelled = await lead('DELETE', `/api/reminders/${created.body.id}`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.cancelledBy, 'lead');
  const other = await remind(lead, utc(START + HOUR));
  const byUser = await user('DELETE', `/api/reminders/${other.body.id}`, {});
  assert.equal(byUser.status, 200, JSON.stringify(byUser.body));
  assert.equal(byUser.body.cancelledBy, 'user');
  assert.deepEqual((await lead('GET', '/api/reminders')).body, []);
  assert.equal((await lead('DELETE', `/api/reminders/${created.body.id}`, {})).status, 409);
  assert.equal((await lead('DELETE', '/api/reminders/rem-00000000', {})).status, 404);
  await clock.advance(2 * HOUR, app.reminders);
  assert.deepEqual(reminderMessages(app), []);
  assert.equal(clock.timers.size, 0, 'no timer waits for a cancelled reminder');
});

test('a reminder for an agent retired before its time goes to the lead that set it', async (t) => {
  const { app, lead, clock } = await team(t);
  await remind(lead, utc(START + HOUR));
  app.store.updateAgent('worker', { status: 'stopped' });
  await clock.advance(HOUR, app.reminders);
  const [message] = reminderMessages(app);
  assert.deepEqual(message.mentions, ['lead']);
  assert.match(message.text, /^@lead Reminder for `worker`, which is retired, so it was not woken: The package/);
  assert.equal(app.store.inbox('worker').length, 0);
  assert.equal(app.store.inbox('lead').length, 1);
});

test('creating a reminder checks the caller, the time, the conversation, the agent and the text', async (t) => {
  const { app, lead, worker, user } = await team(t);
  const at = '2026-12-07T20:40+01:00';
  const refused = [
    [worker, {}, 403],
    [user, {}, 403],
    [user, { from: 'worker' }, 403],
    [lead, { at: '2026-12-07T20:40' }, 400],
    [lead, { at: '2026-12-07 20:40 CET' }, 400],
    [lead, { at: '2026-12-07 20:40 Mars/Olympus' }, 400],
    [lead, { at: '2026-02-30T20:40Z' }, 400],
    [lead, { at: '2026-12-07T11:59Z' }, 400],
    [lead, { at: 1765136400000 }, 400],
    [lead, { conversationId: 'nowhere' }, 404],
    [lead, { conversationId: 'dm-worker' }, 403],
    [lead, { agentId: 'ghost' }, 400],
    [lead, { agentId: 'outsider' }, 400],
    [lead, { text: '   ' }, 400],
    [lead, { text: 'x'.repeat(2001) }, 400],
    [lead, { text: 'Ask @outsider too' }, 400],
    [lead, { text: 'Tell @all' }, 400],
    [lead, { text: 'bad\u0001byte' }, 400],
    [lead, { extra: true }, 400],
  ];
  for (const [caller, patch, status] of refused) {
    const response = await remind(caller, at, patch);
    assert.equal(response.status, status, `${JSON.stringify(patch)}: ${JSON.stringify(response.body)}`);
  }
  app.store.updateAgent('worker', { status: 'stopped' });
  assert.equal((await remind(lead, at)).status, 400, 'a retired agent');
  app.store.updateAgent('worker', { status: 'idle' });
  assert.deepEqual((await lead('GET', '/api/reminders')).body, []);
  assert.equal((await remind(lead, at, { text: 'Mail me@example.com and see `@nobody`' })).status, 201);
});

test('times need an offset or a zone and show in the zone they were given in', () => {
  assert.deepEqual(parseTime('2026-12-07T20:40+01:00'), { dueAt: '2026-12-07T19:40:00.000Z', zone: '+01:00' });
  assert.deepEqual(parseTime('2026-12-07T20:40:30-0330'), { dueAt: '2026-12-08T00:10:30.000Z', zone: '-03:30' });
  assert.deepEqual(parseTime('2026-12-07 19:40Z'), { dueAt: '2026-12-07T19:40:00.000Z', zone: 'UTC' });
  assert.deepEqual(parseTime('2026-12-07 19:40 UTC'), { dueAt: '2026-12-07T19:40:00.000Z', zone: 'UTC' });
  assert.deepEqual(parseTime('2026-12-07 20:40 Europe/Berlin'), {
    dueAt: '2026-12-07T19:40:00.000Z',
    zone: 'Europe/Berlin',
  });
  assert.deepEqual(parseTime('2026-07-07 20:40 Europe/Berlin'), {
    dueAt: '2026-07-07T18:40:00.000Z',
    zone: 'Europe/Berlin',
  });
  assert.deepEqual(parseTime('2026-12-07T19:40:00.250Z'), { dueAt: '2026-12-07T19:40:00.250Z', zone: 'UTC' });
  assert.deepEqual(parseTime(new Date(START).toISOString()), { dueAt: new Date(START).toISOString(), zone: 'UTC' });
  assert.deepEqual(parseTime('2026-12-07 20:40 europe/berlin'), {
    dueAt: '2026-12-07T19:40:00.000Z',
    zone: 'Europe/Berlin',
  });
  assert.deepEqual(parseTime('2026-12-07 19:40 Etc/UTC'), { dueAt: '2026-12-07T19:40:00.000Z', zone: 'UTC' });
  assert.throws(() => parseTime('2026-03-29 02:30 Europe/Berlin'), /does not exist/);
  assert.throws(() => parseTime('2026-10-25 02:30 Europe/Berlin'), /happens twice/);
  assert.throws(() => parseTime('2026-12-07T20:40'), /offset or Z/);
  assert.throws(() => parseTime('2026-12-07T20:40+15:00'), /not a valid UTC offset/);
  assert.throws(() => parseTime('2026-12-07T24:00Z'), /not a valid date/);

  assert.equal(formatTime('2026-12-07T19:40:00.000Z', '+01:00'), '2026-12-07 20:40 +01:00');
  assert.equal(formatTime('2026-12-08T00:10:30.000Z', '-03:30'), '2026-12-07 20:40:30 -03:30');
  assert.equal(formatTime('2026-12-07T19:40:00.000Z', 'UTC'), '2026-12-07 19:40 UTC');
  assert.equal(formatTime('2026-12-07T19:40:00.000Z', 'Europe/Berlin'), '2026-12-07 20:40 Europe/Berlin (UTC+01:00)');
  assert.equal(formatTime('2026-07-07T18:40:00.000Z', 'Europe/Berlin'), '2026-07-07 20:40 Europe/Berlin (UTC+02:00)');

  assert.equal(formatDelay(59_999), 'less than a minute');
  assert.equal(formatDelay(5 * MINUTE + 59_000), '5 min');
  assert.equal(formatDelay(2 * HOUR + 13 * MINUTE), '2 h 13 min');
  assert.equal(formatDelay(3 * HOUR), '3 h');
  assert.equal(formatDelay(76 * HOUR), '3 d 4 h');
});

test('daily and weekday recurrences keep local time across DST gaps, folds and weekends', () => {
  assert.equal(
    nextOccurrence('2026-03-28T01:30:00.000Z', 'Europe/Berlin', 'daily', Date.parse('2026-03-28T01:30:00Z')),
    '2026-03-30T00:30:00.000Z',
    'the nonexistent spring time is skipped',
  );
  assert.equal(
    nextOccurrence('2026-10-24T00:30:00.000Z', 'Europe/Berlin', 'daily', Date.parse('2026-10-24T00:30:00Z')),
    '2026-10-25T00:30:00.000Z',
    'the first instance of the repeated autumn time is used',
  );
  assert.equal(
    nextOccurrence('2026-10-25T00:30:00.000Z', 'Europe/Berlin', 'daily', Date.parse('2026-10-25T00:30:00Z')),
    '2026-10-26T01:30:00.000Z',
    'the day after the autumn fold returns to its standard offset',
  );
  assert.equal(
    nextOccurrence('2026-12-11T08:00:00.000Z', 'Europe/Berlin', 'weekdays', Date.parse('2026-12-11T08:00:00Z')),
    '2026-12-14T08:00:00.000Z',
    'a weekday series skips the weekend',
  );
  assert.equal(
    nextOccurrence('2026-12-07T19:40:00.000Z', '+01:00', 'daily', Date.parse('2026-12-07T19:40:00Z')),
    '2026-12-08T19:40:00.000Z',
    'an explicit offset remains fixed',
  );
});

test('the CLI sends reminder commands as the calling agent', async (t) => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, path: req.url, body: body ? JSON.parse(body) : undefined });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const port = await listenLocal(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = {
    MU_URL: `http://127.0.0.1:${port}`,
    MU_AGENT_ID: 'lead',
    MU_TOKEN: 'a'.repeat(64),
    MU_CONVERSATION_ID: 'dm-lead',
  };
  await main(
    [
      'reminder',
      'create',
      '--at',
      '2026-12-07 20:40 Europe/Berlin',
      '--conversation',
      'work',
      '--agent',
      'worker',
      '--text',
      'Publish',
    ],
    env,
  );
  await main(
    [
      'reminder',
      'create',
      '--at',
      '2026-12-07 17:00 Europe/Berlin',
      '--conversation',
      'work',
      '--agent',
      'worker',
      '--text',
      'Check',
      '--repeat',
      'daily',
    ],
    env,
  );
  await main(['reminder', 'list'], env);
  await main(['reminder', 'cancel', '--id', 'rem-1a2b3c4d'], env);
  await main(
    [
      'reminder',
      'update',
      '--id',
      'rem-1a2b3c4d',
      '--at',
      '2026-12-07T21:00Z',
      '--agent',
      'worker',
      '--repeat',
      'weekdays',
    ],
    env,
  );
  await main(['reminder', 'update', '--id', 'rem-1a2b3c4d', '--repeat', 'none'], env);
  await main(['reminder', 'update', '--id', 'rem-1a2b3c4d', '--text', 'Publish now'], env);
  await assert.rejects(main(['reminder', 'update', '--id', 'rem-1a2b3c4d'], env), /--at, --agent, --text or --repeat/);
  await assert.rejects(main(['reminder', 'update', '--at', '2026-12-07T21:00Z'], env), /--id/);
  await assert.rejects(
    main(['reminder', 'create', '--at', '2026-12-07T20:40Z', '--agent', 'worker', '--text', 'Publish'], env),
    /--conversation/,
    'the conversation is never taken from the turn',
  );
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/api/reminders',
      body: {
        at: '2026-12-07 20:40 Europe/Berlin',
        conversationId: 'work',
        agentId: 'worker',
        text: 'Publish',
        from: 'lead',
      },
    },
    {
      method: 'POST',
      path: '/api/reminders',
      body: {
        at: '2026-12-07 17:00 Europe/Berlin',
        conversationId: 'work',
        agentId: 'worker',
        text: 'Check',
        recurrence: 'daily',
        from: 'lead',
      },
    },
    { method: 'GET', path: '/api/reminders', body: undefined },
    { method: 'DELETE', path: '/api/reminders/rem-1a2b3c4d', body: { from: 'lead' } },
    {
      method: 'PATCH',
      path: '/api/reminders/rem-1a2b3c4d',
      body: { at: '2026-12-07T21:00Z', agentId: 'worker', recurrence: 'weekdays', from: 'lead' },
    },
    { method: 'PATCH', path: '/api/reminders/rem-1a2b3c4d', body: { recurrence: null, from: 'lead' } },
    { method: 'PATCH', path: '/api/reminders/rem-1a2b3c4d', body: { text: 'Publish now', from: 'lead' } },
  ]);
});

const pendingReminder = (id, due, agentId = 'lead', conversationId = 'room-a', recurrence) => ({
  id,
  dueAt: '2026-12-07T19:40:00.000Z',
  zone: '+01:00',
  due,
  // What the service returns: the time in the form that `create` accepts.
  at: due.replace(/ \(UTC[^)]*\)$/, ''),
  conversationId,
  agentId,
  text: `Check ${id}`,
  createdBy: 'lead',
  createdAt: '2026-12-07T12:00:00.000Z',
  ...(recurrence === undefined ? {} : { recurrence }),
});

test('the open conversation shows its pending reminders in one note beside the message count', async (t) => {
  const ui = await fixture(t);
  ui.click('.rail-link[data-view="chat"]');
  await ui.settle();
  ui.$('#conversation-list [data-conversation="room-a"]').click();
  await ui.settle();
  const note = ui.$('#conversation-reminders');
  assert.equal(note.hidden, true);

  const one = { ...initialState(), reminders: [pendingReminder('rem-00000001', '2026-12-07 20:40 +01:00')] };
  ui.update(one);
  await ui.settle();
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'Reminder 2026-12-07 20:40 +01:00');
  assert.equal(note.hasAttribute('title'), false, 'the reminders are in the dropdown, not in a tooltip');
  assert.equal(note.getAttribute('popovertarget'), 'conversation-reminder-list');
  assert.deepEqual(
    [...ui.window.document.querySelectorAll('#conversation-reminder-rows .reminder-row')].map((row) => [
      row.querySelector('.reminder-time').textContent,
      row.querySelector('.reminder-meta').textContent,
      row.querySelector('.reminder-text').textContent,
    ]),
    [['2026-12-07 20:40 +01:00', 'for @lead', 'Check rem-00000001']],
  );

  ui.update({
    ...one,
    reminders: [...one.reminders, pendingReminder('rem-00000002', '2026-12-08 09:00 +01:00')],
  });
  await ui.settle();
  assert.equal(note.textContent, '2 reminders, next 2026-12-07 20:40 +01:00');

  ui.$('#conversation-list [data-conversation="dm-lead"]').click();
  await ui.settle();
  assert.equal(note.hidden, true, 'another conversation has none');
  ui.$('#conversation-list [data-conversation="room-a"]').click();
  await ui.settle();
  assert.equal(note.hidden, false);

  ui.update({ ...one, reminders: [] });
  await ui.settle();
  assert.equal(note.hidden, true, 'a delivered or cancelled reminder leaves the note');
  assert.deepEqual(ui.consoleErrors, []);
});

// Answers the reminder requests of the dashboard like the service does and records them.
function reminderService(ui, respond) {
  const calls = [];
  const real = ui.window.fetch;
  ui.window.fetch = async (path, options) => {
    if (!String(path).startsWith('/api/reminders/')) return real(path, options);
    const call = { path, method: options.method, body: JSON.parse(options.body) };
    calls.push(call);
    const { status = 200, body } = await respond(call);
    return { ok: status < 400, status, json: async () => body };
  };
  return calls;
}

const reminderState = () => ({
  ...initialState(),
  agents: [
    ...initialState().agents,
    { id: 'worker', role: 'worker', adapter: 'manual', status: 'idle', task: 'Build', cwd: '/project', createdAt },
    { id: 'gone', role: 'worker', adapter: 'manual', status: 'stopped', task: 'Old', cwd: '/project', createdAt },
  ],
  conversations: [
    { id: 'dm-lead', kind: 'direct', members: ['user', 'lead'] },
    { id: 'room-a', name: 'Review changes', kind: 'room', members: ['user', 'lead', 'worker', 'gone'] },
  ],
  reminders: [
    pendingReminder('rem-00000001', '2026-12-07 20:40 +01:00', 'lead'),
    pendingReminder('rem-00000002', '2026-12-08 09:00 Europe/Berlin (UTC+01:00)', 'worker', 'room-a'),
    pendingReminder('rem-00000003', '2026-12-09 10:00 +01:00', 'lead', 'dm-lead'),
  ],
});

test('the overview lists every pending reminder, and the dropdown only those of the open conversation', async (t) => {
  const ui = await fixture(t, { initial: reminderState() });
  const rows = (selector) => [...ui.window.document.querySelectorAll(`${selector} .reminder-row`)];
  assert.equal(ui.$('#reminders-section').hidden, false);
  assert.equal(ui.$('#reminders-count').textContent, '3');
  assert.deepEqual(
    rows('#reminder-list').map((row) => [
      row.querySelector('.reminder-where').textContent,
      row.querySelector('.reminder-meta').textContent,
      row.querySelector('.reminder-text').textContent,
    ]),
    [
      ['Review changes', 'Review changes · for @lead', 'Check rem-00000001'],
      ['Review changes', 'Review changes · for @worker', 'Check rem-00000002'],
      ['lead', 'lead · for @lead', 'Check rem-00000003'],
    ],
  );
  ui.click('.rail-link[data-view="chat"]');
  await ui.settle();
  ui.$('#conversation-list [data-conversation="room-a"]').click();
  await ui.settle();
  assert.deepEqual(
    rows('#conversation-reminder-rows').map((row) => row.dataset.reminder),
    ['rem-00000001', 'rem-00000002'],
  );
  assert.equal(ui.$('#conversation-reminders').textContent, '2 reminders, next 2026-12-07 20:40 +01:00');
  ui.update({ ...reminderState(), reminders: [] });
  await ui.settle();
  assert.equal(ui.$('#reminders-section').hidden, true, 'nothing pending, nothing listed');
  assert.deepEqual(ui.consoleErrors, []);
});

test('a reminder is removed after a confirmation, from the dropdown and from the overview', async (t) => {
  const ui = await fixture(t, { initial: reminderState() });
  const calls = reminderService(ui, ({ path }) => ({ body: { id: path.split('/').pop() } }));
  ui.click('.rail-link[data-view="chat"]');
  await ui.settle();
  ui.$('#conversation-list [data-conversation="room-a"]').click();
  await ui.settle();
  const row = (selector, id) => ui.$(`${selector} [data-reminder="${id}"]`);

  row('#conversation-reminder-rows', 'rem-00000001').querySelector('[data-action="remove"]').click();
  assert.match(row('#conversation-reminder-rows', 'rem-00000001').textContent, /Remove this reminder\?/);
  row('#conversation-reminder-rows', 'rem-00000001').querySelector('[data-confirm="keep"]').click();
  assert.deepEqual(calls, [], 'keeping asks nothing of the service');
  assert.ok(row('#conversation-reminder-rows', 'rem-00000001').querySelector('[data-action="remove"]'));

  row('#conversation-reminder-rows', 'rem-00000001').querySelector('[data-action="remove"]').click();
  row('#conversation-reminder-rows', 'rem-00000001').querySelector('[data-confirm="remove"]').click();
  await ui.settle();
  assert.deepEqual(calls, [{ path: '/api/reminders/rem-00000001', method: 'DELETE', body: {} }]);
  assert.equal(row('#conversation-reminder-rows', 'rem-00000001'), null);
  assert.equal(row('#reminder-list', 'rem-00000001'), null, 'it leaves the overview too');
  assert.equal(ui.$('#reminders-count').textContent, '2');

  row('#reminder-list', 'rem-00000003').querySelector('[data-action="remove"]').click();
  row('#reminder-list', 'rem-00000003').querySelector('[data-confirm="remove"]').click();
  await ui.settle();
  assert.equal(calls.length, 2);
  assert.equal(row('#reminder-list', 'rem-00000003'), null);
  assert.deepEqual(ui.consoleErrors, []);
});

test('a refused removal says why and leaves the reminder', async (t) => {
  const ui = await fixture(t, { initial: reminderState() });
  reminderService(ui, () => ({ status: 409, body: { error: 'Reminder rem-00000001 is being posted now' } }));
  const row = () => ui.$('#reminder-list [data-reminder="rem-00000001"]');
  row().querySelector('[data-action="remove"]').click();
  row().querySelector('[data-confirm="remove"]').click();
  await ui.settle();
  assert.match(row().querySelector('.reminder-error').textContent, /being posted now/);
  assert.equal(row().querySelector('.reminder-error').getAttribute('role'), 'alert');
});

test('a reminder is edited in the overview: only changed fields are sent, errors show in the form', async (t) => {
  const ui = await fixture(t, { initial: reminderState() });
  const calls = reminderService(ui, ({ body }) =>
    body.at === 'tomorrow'
      ? { status: 400, body: { error: 'Cannot read the time "tomorrow".' } }
      : {
          body: {
            ...pendingReminder('rem-00000002', '2026-12-08 10:30 Europe/Berlin', 'lead'),
            ...body,
            at: '2026-12-08 10:30 Europe/Berlin',
            due: '2026-12-08 10:30 Europe/Berlin (UTC+01:00)',
            text: body.text ?? 'Check rem-00000002',
          },
        },
  );
  const row = () => ui.$('#reminder-list [data-reminder="rem-00000002"]');
  row().querySelector('[data-action="edit"]').click();
  const form = () => row().querySelector('form');
  assert.equal(form().elements.at.value, '2026-12-08 09:00 Europe/Berlin');
  assert.deepEqual(
    [...form().elements.agentId.options].map((option) => option.value),
    ['lead', 'worker', 'gone'].filter((id) => id !== 'gone'),
    'a retired agent is not offered',
  );
  assert.equal(form().elements.agentId.value, 'worker');
  assert.equal(form().elements.text.value, 'Check rem-00000002');
  assert.equal(ui.window.document.activeElement, form().elements.at, 'the time has the focus');

  form().elements.at.value = 'tomorrow';
  form().requestSubmit();
  await ui.settle();
  assert.deepEqual(
    calls.map((call) => call.body),
    [{ at: 'tomorrow' }],
  );
  assert.match(form().querySelector('.reminder-error').textContent, /Cannot read the time/);
  assert.equal(form().querySelector('.reminder-error').hidden, false);

  form().elements.at.value = '2026-12-08 10:30 Europe/Berlin';
  form().elements.agentId.value = 'lead';
  form().elements.text.value = '  Publish the update.  ';
  form().requestSubmit();
  await ui.settle();
  assert.deepEqual(calls[1], {
    path: '/api/reminders/rem-00000002',
    method: 'PATCH',
    body: { at: '2026-12-08 10:30 Europe/Berlin', agentId: 'lead', text: '  Publish the update.  ' },
  });
  assert.equal(row().querySelector('form'), null, 'the form closes');
  assert.equal(row().querySelector('.reminder-time').textContent, '2026-12-08 10:30 Europe/Berlin (UTC+01:00)');
  assert.deepEqual(ui.consoleErrors, []);
});

test('the reminder editor shows, changes and clears recurrence', async (t) => {
  const initial = reminderState();
  const base = { ...initial.reminders[1], recurrence: 'daily' };
  initial.reminders[1] = base;
  const ui = await fixture(t, { initial });
  let current = base;
  const calls = reminderService(ui, ({ body }) => {
    current = { ...current, ...body };
    if (body.recurrence === null) delete current.recurrence;
    return { body: current };
  });
  const row = () => ui.$('#reminder-list [data-reminder="rem-00000002"]');
  assert.match(row().querySelector('.reminder-meta').textContent, /repeats daily/);

  row().querySelector('[data-action="edit"]').click();
  const form = () => row().querySelector('form');
  assert.deepEqual(
    [...form().elements.recurrence.options].map((option) => [option.value, option.textContent]),
    [
      ['', 'Once'],
      ['daily', 'Every day'],
      ['weekdays', 'Weekdays'],
    ],
  );
  assert.equal(form().elements.recurrence.value, 'daily');
  form().elements.recurrence.value = 'weekdays';
  form().requestSubmit();
  await ui.settle();
  assert.deepEqual(calls[0].body, { recurrence: 'weekdays' });
  assert.match(row().querySelector('.reminder-meta').textContent, /repeats on weekdays/);

  row().querySelector('[data-action="edit"]').click();
  form().elements.recurrence.value = '';
  form().requestSubmit();
  await ui.settle();
  assert.deepEqual(calls[1].body, { recurrence: null });
  assert.doesNotMatch(row().querySelector('.reminder-meta').textContent, /repeats/);
  assert.deepEqual(ui.consoleErrors, []);
});

test('a form being filled in survives unrelated updates, and Escape or Cancel discards it', async (t) => {
  const ui = await fixture(t, { initial: reminderState() });
  const calls = reminderService(ui, () => ({ body: {} }));
  const row = () => ui.$('#reminder-list [data-reminder="rem-00000002"]');
  row().querySelector('[data-action="edit"]').click();
  row().querySelector('form').elements.text.value = 'half-written';
  ui.update({
    ...reminderState(),
    agents: reminderState().agents.map((agent) => (agent.id === 'lead' ? { ...agent, task: 'Other work' } : agent)),
  });
  await ui.settle();
  assert.equal(row().querySelector('form').elements.text.value, 'half-written');

  row()
    .querySelector('form')
    .dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(row().querySelector('form'), null);
  assert.equal(
    ui.window.document.activeElement,
    row().querySelector('[data-action="edit"]'),
    'the focus returns to the Edit button',
  );
  assert.equal(row().querySelector('.reminder-text').textContent, 'Check rem-00000002', 'nothing was saved');
  row().querySelector('[data-action="edit"]').click();
  row().querySelector('form').requestSubmit();
  await ui.settle();
  assert.deepEqual(calls, [], 'saving without a change asks nothing of the service');
  assert.equal(row().querySelector('form'), null);

  // Changed elsewhere while it is edited: the form says so and keeps what the user typed.
  row().querySelector('[data-action="edit"]').click();
  row().querySelector('form').elements.text.value = 'my wording';
  row().querySelector('form').elements.recurrence.value = 'weekdays';
  const lead = {
    ...pendingReminder('rem-00000002', '2026-12-08 11:00 +01:00', 'lead', 'room-a', 'daily'),
    text: "The lead's wording",
  };
  ui.update({
    ...reminderState(),
    reminders: reminderState().reminders.map((item) => (item.id === lead.id ? lead : item)),
  });
  await ui.settle();
  assert.match(
    row().querySelector('.reminder-stale').textContent,
    /Changed elsewhere .* now 2026-12-08 11:00 \+01:00, for @lead: The lead's wording/,
  );
  assert.match(row().querySelector('.reminder-stale').textContent, /Recurrence is now daily\./);
  assert.equal(row().querySelector('.reminder-stale').hidden, false);
  assert.equal(row().querySelector('form').elements.text.value, 'my wording');

  // Posted or cancelled while it is edited: the user is told, with what they typed.
  row().querySelector('form').elements.at.value = '2026-12-09 10:00 Europe/Berlin';
  ui.update({ ...reminderState(), reminders: reminderState().reminders.filter((item) => item.id !== 'rem-00000002') });
  await ui.settle();
  assert.equal(row(), null, 'the reminder left the list');
  assert.equal(ui.window.document.querySelector('.reminder-form'), null);
  assert.equal(ui.$('#reminders-notice').hidden, false);
  assert.match(
    ui.$('#reminders-notice').textContent,
    /The reminder for 2026-12-08 09:00 Europe\/Berlin \(UTC\+01:00\) was posted or cancelled before your change was saved/,
  );
  assert.equal(
    ui.$('#reminders-notice .reminder-notice-draft').textContent,
    'Time: 2026-12-09 10:00 Europe/Berlin\nText: my wording\nRepeat: on weekdays',
  );
  ui.$('#reminders-notice .text-button').click();
  assert.equal(ui.$('#reminders-notice').hidden, true);

  // The notice stays visible when it was the last reminder.
  ui.update({ ...reminderState(), reminders: [reminderState().reminders[0]] });
  await ui.settle();
  ui.$('#reminder-list [data-action="edit"]').click();
  ui.update({ ...reminderState(), reminders: [] });
  await ui.settle();
  assert.equal(ui.$('#reminders-section').hidden, false, 'the section stays for the notice');
  assert.equal(ui.$('#reminder-list').children.length, 0);
  assert.match(ui.$('#reminders-notice').textContent, /posted or cancelled/);
  assert.deepEqual(ui.consoleErrors, []);
});

test('a cancel cannot race a post: one in flight is refused, one queued behind it is never posted', async (t) => {
  const releases = [];
  const { app, lead, clock } = await team(t, {
    // A post that the test never releases fails when the app closes, so a regression fails the test instead of hanging it.
    send: (record, { chat }) =>
      new Promise((resolve, reject) => {
        chat.cut.add(reject);
        releases.push(() => resolve(record()));
      }),
  });
  const first = await remind(lead, utc(START + MINUTE), { text: 'first' });
  const second = await remind(lead, utc(START + MINUTE), { text: 'second' });
  await clock.advance(MINUTE, { settled: () => new Promise((resolve) => setImmediate(resolve)) });
  assert.equal(releases.length, 1, 'the first post waits for its confirmation');
  assert.equal((await lead('DELETE', `/api/reminders/${first.body.id}`, {})).status, 409, 'in flight');
  assert.equal((await lead('DELETE', `/api/reminders/${second.body.id}`, {})).status, 200, 'queued behind it');
  for (let round = 0; round < 3; round += 1) {
    for (const release of releases.splice(0)) release();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await app.reminders.settled();
  assert.deepEqual(
    reminderMessages(app).map((message) => message.text.split('\n')[0]),
    ['@worker first'],
  );
});

test('the lead and the user change a pending reminder with the checks of creating one', async (t) => {
  const { app, lead, worker, user } = await team(t);
  const created = await remind(lead, '2026-12-07T20:40+01:00');
  assert.equal(created.body.at, '2026-12-07 20:40 +01:00');
  const path = `/api/reminders/${created.body.id}`;
  await user('POST', '/api/agents', { id: 'retired', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  await user('POST', '/api/agents', { id: 'second', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  await user('POST', '/api/conversations/work/members', { from: 'lead', members: ['retired', 'second'] });
  app.store.updateAgent('retired', { status: 'stopped' });
  /** @type {[typeof lead, object, number][]} */
  const refused = [
    [worker, { text: 'x' }, 403],
    [lead, {}, 400],
    [lead, { from: 'lead' }, 400],
    [lead, { conversationId: 'dm-lead' }, 400],
    [lead, { createdBy: 'worker' }, 400],
    [lead, { at: '2026-12-07T20:40' }, 400],
    [lead, { at: '2026-12-07 20:40 CET' }, 400],
    [lead, { at: '2026-12-07T11:59Z' }, 400],
    [lead, { at: 1765136400000 }, 400],
    [lead, { agentId: 'ghost' }, 400],
    [lead, { agentId: 'outsider' }, 400],
    [lead, { agentId: 'retired' }, 400],
    [lead, { agentId: '' }, 400],
    [lead, { text: '   ' }, 400],
    [lead, { text: 'x'.repeat(2001) }, 400],
    [lead, { text: 'Ask @outsider too' }, 400],
    [lead, { text: 'bad\u0001byte' }, 400],
    [lead, { text: 'fine', agentId: 'ghost' }, 400],
  ];
  for (const [caller, patch, status] of refused) {
    const response = await caller('PATCH', path, patch);
    assert.equal(response.status, status, `${JSON.stringify(patch)}: ${JSON.stringify(response.body)}`);
  }
  const [unchanged] = (await lead('GET', '/api/reminders')).body;
  assert.equal(unchanged.text, 'The package is seven days old now; publish the update.', 'a refusal changes nothing');
  assert.equal(unchanged.dueAt, '2026-12-07T19:40:00.000Z');
  assert.equal(unchanged.agentId, 'worker');
  assert.equal((await lead('PATCH', '/api/reminders/rem-00000000', { text: 'x' })).status, 404);

  const byLead = await lead('PATCH', path, { at: '2026-12-08 09:15 Europe/Berlin', text: '  Publish at nine.  ' });
  assert.equal(byLead.status, 200, JSON.stringify(byLead.body));
  assert.equal(byLead.body.due, '2026-12-08 09:15 Europe/Berlin (UTC+01:00)');
  assert.equal(byLead.body.at, '2026-12-08 09:15 Europe/Berlin');
  assert.equal(byLead.body.text, 'Publish at nine.');
  assert.equal(byLead.body.agentId, 'worker', 'a field that is not given stays');
  assert.equal(parseTime(byLead.body.at).dueAt, byLead.body.dueAt, '`at` reads back as the same instant');

  const byUser = await user('PATCH', path, { agentId: 'second' });
  assert.equal(byUser.status, 200, JSON.stringify(byUser.body));
  assert.deepEqual(
    [byUser.body.agentId, byUser.body.text, byUser.body.createdBy, byUser.body.conversationId],
    ['second', 'Publish at nine.', 'lead', 'work'],
  );
  assert.deepEqual(
    (await user('GET', '/api/reminders')).body.map((reminder) => reminder.agentId),
    ['second'],
  );
});

test('a reminder that was cancelled or posted can no longer be changed', async (t) => {
  const { app, lead, user, clock } = await team(t);
  const cancelled = await remind(lead, utc(START + HOUR));
  await lead('DELETE', `/api/reminders/${cancelled.body.id}`, {});
  const refused = await user('PATCH', `/api/reminders/${cancelled.body.id}`, { text: 'again' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /was cancelled at/);

  const due = await remind(lead, utc(START + 2 * HOUR), { text: 'Go' });
  await clock.advance(2 * HOUR, app.reminders);
  const posted = await user('PATCH', `/api/reminders/${due.body.id}`, { text: 'Too late' });
  assert.equal(posted.status, 409);
  assert.match(posted.body.error, /already delivered as message #/);
  assert.equal((await user('DELETE', `/api/reminders/${due.body.id}`, {})).status, 409);
  assert.deepEqual(
    reminderMessages(app).map((message) => message.text.split('\n')[0]),
    ['@worker Go'],
  );
});

test('an edit cannot race a post: one in flight is refused, one queued behind it is posted as edited or not yet', async (t) => {
  const releases = [];
  const { app, lead, user, clock } = await team(t, {
    send: (record, { chat }) =>
      new Promise((resolve, reject) => {
        chat.cut.add(reject);
        releases.push(() => resolve(record()));
      }),
  });
  const first = await remind(lead, utc(START + MINUTE), { text: 'first' });
  const reworded = await remind(lead, utc(START + MINUTE), { text: 'second' });
  const postponed = await remind(lead, utc(START + MINUTE), { text: 'third' });
  await clock.advance(MINUTE, { settled: () => new Promise((resolve) => setImmediate(resolve)) });
  assert.equal(releases.length, 1, 'the first post waits for its confirmation');
  const inFlight = await user('PATCH', `/api/reminders/${first.body.id}`, { text: 'changed' });
  assert.equal(inFlight.status, 409, 'in flight');
  assert.match(inFlight.body.error, /is being posted now/);
  assert.equal((await user('PATCH', `/api/reminders/${reworded.body.id}`, { text: 'second, reworded' })).status, 200);
  assert.equal(
    (await user('PATCH', `/api/reminders/${postponed.body.id}`, { at: utc(START + 3 * HOUR) })).status,
    200,
    'moved past now while it waits in the pass',
  );
  for (let round = 0; round < 4; round += 1) {
    for (const release of releases.splice(0)) release();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await app.reminders.settled();
  assert.deepEqual(
    reminderMessages(app).map((message) => message.text.split('\n')[0]),
    ['@worker first', '@worker second, reworded'],
  );
  assert.deepEqual(
    (await lead('GET', '/api/reminders')).body.map((reminder) => reminder.text),
    ['third'],
    'the postponed one is still pending',
  );
  assert.ok(clock.timers.size > 0, 'a timer waits for the postponed one');
});

test('moving a reminder earlier re-arms the timer for its new time', async (t) => {
  const { app, lead, user, clock } = await team(t);
  const created = await remind(lead, utc(START + 30 * MINUTE));
  const moved = await user('PATCH', `/api/reminders/${created.body.id}`, { at: utc(START + 30_000) });
  assert.equal(moved.status, 200);
  await clock.advance(30_000, app.reminders);
  assert.equal(reminderMessages(app).length, 1, 'posted at its new, earlier time');
});

test('moving a reminder later posts it at its new time only', async (t) => {
  const { app, lead, user, clock } = await team(t);
  const created = await remind(lead, utc(START + 10 * MINUTE));
  const moved = await user('PATCH', `/api/reminders/${created.body.id}`, { at: utc(START + 30 * MINUTE) });
  assert.equal(moved.status, 200);
  await clock.advance(20 * MINUTE, app.reminders);
  assert.equal(reminderMessages(app).length, 0, 'not at the old time');
  await clock.advance(10 * MINUTE, app.reminders);
  assert.equal(reminderMessages(app).length, 1, 'at the new one');
});

test('a reminder that keeps failing does not delay the next one', async (t) => {
  const { app, lead, clock } = await team(t, {
    send: async (record, { text }) => {
      if (text.includes('ALPHA')) throw new Error('channel sync failed');
      return record();
    },
  });
  await remind(lead, utc(START + MINUTE), { text: 'ALPHA' });
  await remind(lead, utc(START + MINUTE + 10_000), { text: 'BETA' });
  await clock.advance(MINUTE + 10_000, app.reminders);
  assert.deepEqual(
    reminderMessages(app).map((message) => message.text.split('\n')[0]),
    ['@worker BETA'],
    'BETA goes out at its time',
  );
  // One created while the failing one waits for its retry is not held back either.
  await remind(lead, utc(START + MINUTE + 20_000), { text: 'GAMMA' });
  await clock.advance(10_000, app.reminders);
  assert.equal(reminderMessages(app).length, 2);
  assert.doesNotMatch(reminderMessages(app)[1].text, /late/);
});
