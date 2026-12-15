import { randomUUID } from 'node:crypto';
import { MAX_MESSAGE_BYTES } from './chat.mjs';
import { httpError as bad } from './http-error.mjs';
import { RECHECK_MS, systemClock } from './reminders.mjs';
import { MENTION } from './store.mjs';

export const DEFAULT_EVERY_MINUTES = 60;
const MAX_TEXT = 4000;
// eslint-disable-next-line no-control-regex -- the pattern is about control characters
const IRC_CONTROL = /[\0\x01]/;

/**
 * @typedef {{ id: string, conversationId: string, roomId: string, from: string, text: string, createdAt: string,
 *   dueAt: string, batch?: string, foldedBy?: number }} DigestItem
 */

// The message that posts a batch has this transport ID. The ID is unique in the messages table, so every item of the
// batch is delivered exactly when that message exists. A batch never changes once its items have it.
export const transportIdOf = (batch) => `digest:${batch}`;

// The windows start at UTC midnight and divide the day, so the times are the same every day: on the hour by default.
export function checkedEveryMinutes(value) {
  if (!Number.isInteger(value) || value < 1 || value > 1440 || 1440 % value)
    throw new Error(`Invalid digest.everyMinutes: expected a whole number of minutes that divides 1440, got ${value}`);
  return value;
}
export const windowEnd = (ms, everyMinutes) => {
  const size = everyMinutes * 60_000;
  return (Math.floor(ms / size) + 1) * size;
};

// An item leaves the held set when its digest batch is posted or a lead reply covers its unbatched row.
const HELD =
  "(json_extract(d.data,'$.foldedBy') IS NULL AND (json_extract(d.data,'$.batch') IS NULL OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.transport_id='digest:' || json_extract(d.data,'$.batch'))))";

const bullet = (text) => `- ${text.replace(/\n/g, '\n  ')}`;
// A digest joins texts that were checked one by one, and a code span can pair across them, so no part of it may hold
// what reads as a mention even inside code. A room's name is free text: a word joiner after its @ keeps it as written.
const heading = (name) => name.replace(/\s+/g, ' ').replace(/@(?=[a-z])/gi, '@\u2060');
const CLOSED_CODE = /(```|~~~)[\s\S]*?\1|(`+)[\s\S]*?\2/g;
const hasUnclosedCode = (text) => /`|~~~/.test(text.replace(CLOSED_CODE, ''));

/**
 * The message of one batch: its items grouped by the room they came from, the rooms in the order of their first item.
 * @param {DigestItem[]} items
 * @param {(id: string) => string} roomName
 */
export function digestText(items, roomName) {
  const rooms = new Map();
  for (const item of items) rooms.set(item.roomId, [...(rooms.get(item.roomId) ?? []), item]);
  const count = items.length === 1 ? '1 routine update' : `${items.length} routine updates`;
  const sections = [...rooms].map(
    ([roomId, held]) =>
      `**${heading(roomName(roomId))}**${roomId === held[0].conversationId ? '' : ` · \`${roomId}\``}\n${held.map((item) => bullet(item.text)).join('\n')}`,
  );
  return `Digest: ${count} from the lead.\n\n${sections.join('\n\n')}`;
}

/**
 * The digest: routine results that the lead holds for its direct chat with the user, posted there as one message per
 * window, or folded into the lead's reply when the user writes there. See "Digest" in docs/architecture.md.
 * @param {{ store: import('./store.mjs').Store, chat: any, everyMinutes?: number, clock?: import('./reminders.mjs').Clock,
 *   turnConversation?: (agentId: string) => string | null, log?: (text: string) => void }} options
 */
export function createDigest({
  store,
  chat,
  everyMinutes = DEFAULT_EVERY_MINUTES,
  clock = systemClock,
  turnConversation = () => null,
  log = (text) => console.error(text),
}) {
  checkedEveryMinutes(everyMinutes);
  store.db.exec('CREATE TABLE IF NOT EXISTS digest_items (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const read = (row) => /** @type {DigestItem} */ (JSON.parse(/** @type {string} */ (row.data)));
  /** @returns {DigestItem[]} */
  const pending = () =>
    store.db.prepare(`SELECT d.data FROM digest_items d WHERE ${HELD} ORDER BY d.rowid`).all().map(read);
  // Delivery bookkeeping stays private; a reader sees the item as it was held.
  /** @param {DigestItem} item */
  const show = (item) => {
    const { batch: _batch, foldedBy: _foldedBy, ...held } = item;
    return /** @type {DigestItem} */ (held);
  };
  const list = () => pending().map(show);
  const find = (id) => {
    const row = store.db.prepare(`SELECT d.data FROM digest_items d WHERE d.id=? AND ${HELD}`).get(id);
    return row ? show(read(row)) : null;
  };
  /** @param {string} conversationId @param {string[]} ids @param {number} messageId */
  const foldItems = (conversationId, ids, messageId) => {
    if (!Number.isSafeInteger(messageId)) throw new Error(`Invalid lead reply message ID: ${messageId}`);
    const findHeld = store.db.prepare(
      `SELECT d.data FROM digest_items d WHERE d.id=? AND json_extract(d.data,'$.conversationId')=? AND json_extract(d.data,'$.batch') IS NULL AND ${HELD}`,
    );
    const update = store.db.prepare('UPDATE digest_items SET data=? WHERE id=?');
    /** @type {string[]} */
    const folded = [];
    store.db.exec('BEGIN');
    try {
      for (const id of new Set(ids)) {
        const row = findHeld.get(id, conversationId);
        if (!row) continue;
        update.run(JSON.stringify({ ...read(row), foldedBy: messageId }), id);
        folded.push(id);
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    if (folded.length) {
      store.changed(...folded.map((id) => /** @type {[string, string]} */ (['digest', id])));
      arm();
    }
    return folded.length;
  };
  const roomName = (id) => {
    const conversation = store.conversation(id);
    if (conversation?.kind === 'direct') return 'This chat';
    return conversation?.name || id;
  };

  let timer = null,
    stopped = true,
    pass = Promise.resolve();
  // Batches that the last pass could not post, whether it found the chat disconnected, and whether it failed as a
  // whole. What is due then waits RECHECK_MS, or for the chat to connect, instead of being tried again at once.
  let failed = new Set(),
    offline = false,
    broken = false;
  const arm = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    if (stopped) return;
    const now = clock.now();
    // A batch that failed waits for its retry; one that has not been tried, as after a crash, goes at once.
    const delays = pending().map((item) => {
      const wait = item.batch ? 0 : Date.parse(item.dueAt) - now;
      if (wait > 0) return Math.min(wait, RECHECK_MS);
      return offline || broken || (item.batch && failed.has(item.batch)) ? RECHECK_MS : 0;
    });
    if (!delays.length) return;
    timer = clock.setTimeout(
      () => {
        timer = null;
        void deliverDue();
      },
      Math.min(...delays),
    );
  };

  // Gives each item of `fresh` its batch, in one synchronous step, so no item can join a batch whose message is being
  // posted. A batch holds the items of one conversation, by room, until its message would exceed the chat's limit.
  /** @param {DigestItem[]} fresh */
  const batchItems = (fresh) => {
    const batches = [];
    for (const conversationId of new Set(fresh.map((item) => item.conversationId))) {
      const here = fresh.filter((item) => item.conversationId === conversationId);
      const ordered = [...new Set(here.map((item) => item.roomId))].flatMap((roomId) =>
        here.filter((item) => item.roomId === roomId),
      );
      let current = null;
      for (const item of ordered) {
        if (current && Buffer.byteLength(digestText([...current, item], roomName)) <= MAX_MESSAGE_BYTES)
          current.push(item);
        else batches.push((current = [item]));
      }
    }
    const update = store.db.prepare('UPDATE digest_items SET data=? WHERE id=?');
    const used = store.db.prepare('SELECT 1 FROM messages WHERE transport_id=?');
    store.db.exec('BEGIN');
    try {
      for (const batch of batches) {
        const id = randomUUID();
        // Any message with this transport ID would count the batch as delivered, so a reused ID must fail.
        if (used.get(transportIdOf(id))) throw new Error(`Digest batch ID ${id} is already in use`);
        for (const item of batch) update.run(JSON.stringify({ ...item, batch: id }), item.id);
      }
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  };

  const runPass = async () => {
    if (stopped) return;
    offline = !chat.state.connected;
    if (offline) return;
    const now = clock.now();
    batchItems(pending().filter((item) => !item.batch && Date.parse(item.dueAt) <= now));
    const batches = new Map();
    for (const item of pending()) if (item.batch) batches.set(item.batch, [...(batches.get(item.batch) ?? []), item]);
    const failures = new Set();
    for (const [batch, items] of batches) {
      if (stopped) return;
      const { conversationId } = items[0];
      try {
        await chat.send('system', digestText(items, roomName), conversationId, { transportId: transportIdOf(batch) });
      } catch (error) {
        failures.add(batch);
        log(
          `Digest batch ${batch} (${items.length} items) could not be posted in ${conversationId}: ${error.message}. Unless its message was recorded, Mu tries again.`,
        );
      }
      if (stopped) return;
      // A failed send may still have recorded the message, which delivers the batch too.
      store.changed(...items.map((item) => /** @type {[string, string]} */ (['digest', item.id])));
    }
    failed = failures;
  };
  // Passes run one after another, so a batch is never posted by two at once. A pass that fails still sets the timer
  // for what it left held.
  const deliverDue = () => {
    pass = pass
      .then(async () => {
        await runPass();
        broken = false;
      })
      .catch(failedPass)
      .then(arm)
      .catch(failedPass);
    return pass;
  };

  function failedPass(error) {
    broken = true;
    log(`Digest delivery failed: ${error.stack || error.message}`);
  }

  const add = (input, from) => {
    if (store.agent(from)?.role !== 'lead') throw bad('Only the team lead holds results for the digest', 403);
    for (const key of Object.keys(input)) if (!['from', 'text'].includes(key)) throw bad(`Unknown digest field ${key}`);
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.trim().length > MAX_TEXT)
      throw bad(`text must contain 1–${MAX_TEXT} characters`);
    const text = input.text.trim();
    if (IRC_CONTROL.test(text)) throw bad('text cannot contain IRC control delimiters');
    if (text.match(MENTION))
      throw bad(
        'A digest item cannot hold an @name, not even in code: it goes to your direct chat with the user, joined with other items. Send what needs someone to act with say.',
      );
    if (hasUnclosedCode(text))
      throw bad(
        'A digest item must close every code span and fence it opens: the digest joins it with other items into one message.',
      );
    const conversation = store.conversation(`dm-${from}`);
    if (!conversation?.members.includes('user')) throw bad(`@${from} has no direct chat with the user`, 409);
    const now = clock.now();
    /** @type {DigestItem} */
    const item = {
      id: `dig-${randomUUID().slice(0, 8)}`,
      conversationId: conversation.id,
      roomId: turnConversation(from) ?? conversation.id,
      from,
      text,
      createdAt: new Date(now).toISOString(),
      dueAt: new Date(windowEnd(now, everyMinutes)).toISOString(),
    };
    store.db.prepare('INSERT INTO digest_items (id,data) VALUES (?,?)').run(item.id, JSON.stringify(item));
    store.changed(['digest', item.id]);
    arm();
    return show(item);
  };

  // The items of a conversation after `after`, a position that this returns as `cursor`: the newest `limit`, oldest
  // first, each with the ID of the message that delivered it, or null while it is held. The lead's direct-chat session
  // reads them, since the digest that carries them is a message from Mu, not from one of the lead's sessions.
  /** @param {string} conversationId @param {number} after @param {number} limit */
  const heldAfter = (conversationId, after, limit) => {
    const rows = store.db
      .prepare(
        "SELECT d.rowid AS seq, d.data, m.id AS messageId, json_extract(d.data,'$.foldedBy') AS foldedIn FROM digest_items d LEFT JOIN messages m ON m.transport_id='digest:' || json_extract(d.data,'$.batch') WHERE json_extract(d.data,'$.conversationId')=? AND d.rowid>? ORDER BY d.rowid DESC LIMIT ?",
      )
      .all(conversationId, after, limit + 1);
    return {
      items: rows
        .slice(0, limit)
        .reverse()
        .map((row) => {
          const item = show(read(row));
          const postedIn = row.messageId === null ? null : Number(row.messageId);
          const foldedIn = row.foldedIn === null ? null : Number(row.foldedIn);
          return { ...item, roomName: roomName(item.roomId), postedIn, foldedIn };
        }),
      omitted: rows.length > limit,
      cursor: rows.length ? Number(rows[0].seq) : after,
    };
  };

  const visibleTo = (caller) =>
    list().filter((item) => caller === 'user' || store.conversation(item.conversationId)?.members.includes(caller));

  const onChat = () => {
    if (!stopped && chat.state.connected && pending().length) void deliverDue();
  };
  const handle = async ({ request, response, pathname, body, send, actor }) => {
    if (pathname !== '/api/digest') return false;
    if (request.method === 'GET') {
      send(response, 200, visibleTo(request.caller));
      return true;
    }
    if (request.method === 'POST') {
      const input = await body(request);
      send(response, 201, add(input, actor(request, input)));
      return true;
    }
    throw bad('Unsupported digest operation', 405);
  };

  return {
    list,
    find,
    add,
    foldItems,
    heldAfter,
    handle,
    deliverDue,
    everyMinutes,
    // Resolves once the passes started so far have ended.
    settled: () => pass,
    // Posts what fell due while Mu was not running, then waits for the next window.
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
