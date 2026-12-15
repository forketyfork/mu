import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, loadConfig, ROOT } from '../src/server.mjs';
import { main } from '../src/cli.mjs';
import { MAX_MESSAGE_BYTES } from '../src/chat.mjs';
import { RECHECK_MS } from '../src/reminders.mjs';
import { transportIdOf, windowEnd } from '../src/digest.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { fixture, initialState } from './ui-fixture.mjs';

const START = Date.parse('2026-12-11T13:20:00Z');
const MINUTE = 60_000;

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
    // Moves the clock without firing anything, as time passes while Mu is not running.
    jump(ms) {
      now += ms;
    },
    // Moves the clock to each timer that falls due on the way, fires it, and waits for the pass it starts.
    async advance(ms, digest) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        now = next.at;
        next.callback();
        await digest.settled();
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
  close() {
    for (const cut of this.cut) cut(new Error('IRC connection shutting down'));
  }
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

async function start(t, { dataDir, home, clock, send = null, everyMinutes }) {
  const port = await freePort();
  const app = await createApp({
    home,
    port,
    dataDir,
    clock,
    chatFactory: (options) => new FakeChat(options, { send }),
    pricing: offlinePricing(),
    platform: 'darwin',
    ...(everyMinutes && { digestEveryMinutes: everyMinutes }),
  });
  await app.start();
  await app.digestWindow.settled();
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
  return { app, port, url: `http://127.0.0.1:${port}`, user, lead: turn('lead'), worker: turn('worker'), close };
}

async function team(t, options = {}) {
  const dataDir = await shortTempDir(t, 'digest');
  const home = await temporaryMuHome(t);
  const clock = options.clock ?? fakeClock();
  const running = await start(t, { dataDir, home, clock, send: options.send, everyMinutes: options.everyMinutes });
  const { user } = running;
  const made = await user('POST', '/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  for (const [id, name] of [
    ['soc2', 'SOC2 export'],
    ['factory', 'Factory cutover'],
  ])
    assert.equal(
      (await user('POST', '/api/conversations', { kind: 'room', id, name, from: 'lead', members: [] })).status,
      201,
    );
  const worker = await user('POST', '/api/agents', {
    id: 'worker',
    role: 'worker',
    adapter: 'manual',
    cwd: ROOT,
    task: '',
    conversationId: 'soc2',
    from: 'lead',
  });
  assert.equal(worker.status, 201, JSON.stringify(worker.body));
  return {
    ...running,
    dataDir,
    home,
    clock,
    restart: (send = null) => start(t, { dataDir, home, clock, send, everyMinutes: options.everyMinutes }),
  };
}

// Holds an item as the lead's session in a room does: the chat turn in that room is what the item records.
async function hold(app, lead, roomId, text) {
  app.runner.active.set('lead', /** @type {any} */ ({ conversationId: roomId }));
  try {
    return await lead('POST', '/api/digest', { text });
  } finally {
    app.runner.active.delete('lead');
  }
}
const digests = (app) => app.store.messages(1000, 'dm-lead').filter((message) => message.from === 'system');

test('held results go out as one message at the end of the window, grouped by room', async (t) => {
  const { app, lead, user, clock } = await team(t);
  const first = await hold(app, lead, 'soc2', 'PR 54 is ready for your merge.');
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.match(first.body.id, /^dig-[a-f0-9]{8}$/);
  assert.equal(first.body.dueAt, '2026-12-11T14:00:00.000Z');
  assert.equal(first.body.roomId, 'soc2');
  assert.equal(first.body.conversationId, 'dm-lead');
  await hold(app, lead, 'factory', 'The preprod smoke test passed.');
  await hold(app, lead, 'soc2', 'PR 55 is ready for your merge.\nIt fixes the date column.');
  const plain = await lead('POST', '/api/digest', { text: 'The nightly build is green.' });
  assert.equal(plain.body.roomId, 'dm-lead', 'outside a turn the item comes from the direct chat itself');
  assert.deepEqual(
    (await user('GET', '/api/state')).body.digest.map((item) => item.text.split('\n')[0]),
    [
      'PR 54 is ready for your merge.',
      'The preprod smoke test passed.',
      'PR 55 is ready for your merge.',
      'The nightly build is green.',
    ],
  );
  assert.equal((await lead('GET', '/api/digest')).body.length, 4);
  assert.deepEqual((await user('GET', '/api/digest')).body, (await user('GET', '/api/state')).body.digest);

  await clock.advance(40 * MINUTE - 1, app.digestWindow);
  assert.deepEqual(digests(app), [], 'nothing is posted before the window ends');

  await clock.advance(1, app.digestWindow);
  const [message, ...more] = digests(app);
  assert.deepEqual(more, []);
  assert.deepEqual(message.mentions, []);
  assert.equal(
    message.text,
    [
      'Digest: 4 routine updates from the lead.',
      '',
      '**SOC2 export** · `soc2`',
      '- PR 54 is ready for your merge.',
      '- PR 55 is ready for your merge.\n  It fixes the date column.',
      '',
      '**Factory cutover** · `factory`',
      '- The preprod smoke test passed.',
      '',
      '**This chat**',
      '- The nightly build is green.',
    ].join('\n'),
  );
  assert.deepEqual(app.store.inbox('lead'), [], 'the digest wakes nobody');
  assert.deepEqual((await user('GET', '/api/digest')).body, []);

  await clock.advance(2 * 60 * MINUTE, app.digestWindow);
  assert.equal(digests(app).length, 1, 'an empty window posts nothing');
});

test('a direct chat message leaves held results for the lead turn and the window-end fallback', async (t) => {
  const { app, lead, user, clock } = await team(t);
  await hold(app, lead, 'soc2', 'PR 54 is ready for your merge.');
  await user('POST', '/api/messages', { conversationId: 'soc2', text: '@lead which PR?' });
  await app.digestWindow.settled();
  assert.deepEqual(digests(app), [], 'a message elsewhere does not');

  const asked = await user('POST', '/api/messages', { conversationId: 'dm-lead', text: 'Anything for me?' });
  assert.equal(asked.status, 201);
  await app.digestWindow.settled();
  assert.deepEqual(digests(app), [], 'the held results go to the lead prompt first');
  assert.equal((await user('GET', '/api/digest')).body.length, 1);

  await clock.advance(40 * MINUTE, app.digestWindow);
  const [message] = digests(app);
  assert.ok(message.id > asked.body.id);
  assert.match(message.text, /^Digest: 1 routine update from the lead/);
  assert.deepEqual((await user('GET', '/api/digest')).body, []);

  const later = await hold(app, lead, 'soc2', 'PR 56 is ready for your merge.');
  assert.equal(later.body.dueAt, '2026-12-11T15:00:00.000Z');
  await clock.advance(60 * MINUTE, app.digestWindow);
  assert.equal(digests(app).length, 2, 'an item held after the early post waits for its window');
  assert.match(digests(app)[1].text, /PR 56/);
});

test('held items survive a restart and go out once when their window ended while Mu was down', async (t) => {
  const first = await team(t);
  await hold(first.app, first.lead, 'soc2', 'PR 54 is ready for your merge.');
  await first.close();
  first.clock.jump(2 * 60 * MINUTE);
  const second = await first.restart();
  assert.equal(digests(second.app).length, 1);
  await second.close();
  const third = await first.restart();
  assert.equal(digests(third.app).length, 1, 'a delivered batch is never posted again');
  assert.deepEqual((await third.user('GET', '/api/digest')).body, []);
});

test('a batch is posted exactly once: a send that recorded its message is not repeated, one that did not is', async (t) => {
  let mode = 'record-then-fail';
  const sends = [];
  const { app, lead, user, clock } = await team(t, {
    send: async (record, { chat, text }) => {
      sends.push(text);
      if (mode === 'record-then-fail') {
        record();
        throw new Error('IRC did not confirm the complete message');
      }
      if (mode === 'fail') throw new Error('IRC is disconnected');
      if (mode === 'hang') return chat.hang();
      return record();
    },
  });
  await hold(app, lead, 'soc2', 'First.');
  await clock.advance(40 * MINUTE, app.digestWindow);
  await clock.advance(5 * RECHECK_MS, app.digestWindow);
  assert.equal(digests(app).length, 1);
  assert.equal(sends.length, 1, 'the recorded message ends the batch');

  mode = 'fail';
  await hold(app, lead, 'soc2', 'Second.');
  await clock.advance(60 * MINUTE, app.digestWindow);
  assert.equal(digests(app).length, 1);
  assert.equal((await user('GET', '/api/digest')).body.length, 1, 'a failed batch stays held');
  await hold(app, lead, 'factory', 'Third.');
  mode = 'ok';
  await clock.advance(RECHECK_MS, app.digestWindow);
  assert.equal(digests(app).length, 2, 'the failed batch is tried again a minute later');
  assert.match(digests(app)[1].text, /Second\./);
  assert.doesNotMatch(digests(app)[1].text, /Third\./, 'a batch keeps the items it was given');
  assert.equal((await user('GET', '/api/digest')).body.length, 1);
});

test('a send cut by a shutdown is completed by the next start, and a disconnected chat holds the items', async (t) => {
  const first = await team(t, { send: async (record, { chat }) => chat.hang() });
  await hold(first.app, first.lead, 'soc2', 'PR 54 is ready for your merge.');
  first.clock.jump(40 * MINUTE);
  void first.app.digestWindow.deliverDue();
  await new Promise((resolve) => setImmediate(resolve));
  await first.close();
  const second = await first.restart();
  assert.equal(digests(second.app).length, 1);

  await hold(second.app, second.lead, 'soc2', 'PR 55 is ready for your merge.');
  second.app.chat.state.connected = false;
  second.app.chat.emit('change');
  await first.clock.advance(60 * MINUTE, second.app.digestWindow);
  assert.equal(digests(second.app).length, 1);
  second.app.chat.state.connected = true;
  second.app.chat.emit('change');
  await second.app.digestWindow.settled();
  assert.equal(digests(second.app).length, 2);
});

test('a window too large for one message is posted in several, each under the chat limit', async (t) => {
  const { app, lead, clock } = await team(t);
  for (let index = 0; index < 40; index += 1)
    assert.equal((await hold(app, lead, index % 2 ? 'soc2' : 'factory', `${index} ${'x'.repeat(3990)}`)).status, 201);
  await clock.advance(40 * MINUTE, app.digestWindow);
  const posted = digests(app);
  assert.ok(posted.length > 1);
  for (const message of posted) assert.ok(Buffer.byteLength(message.text) <= MAX_MESSAGE_BYTES);
  const items = posted.flatMap((message) => [...message.text.matchAll(/^- (\d+) /gm)].map((match) => Number(match[1])));
  assert.deepEqual(
    [...items].sort((a, b) => a - b),
    Array.from({ length: 40 }, (_, index) => index),
  );
});

test('only the lead holds results, without mentions, in its direct chat with the user', async (t) => {
  const { app, lead, worker, user } = await team(t);
  assert.equal((await worker('POST', '/api/digest', { text: 'Done.' })).status, 403);
  assert.equal((await user('POST', '/api/digest', { text: 'Done.' })).status, 403);
  assert.equal((await lead('POST', '/api/digest', { text: ' ' })).status, 400);
  assert.equal((await lead('POST', '/api/digest', { text: 'x'.repeat(4001) })).status, 400);
  assert.equal((await lead('POST', '/api/digest', { text: 'Done.', conversationId: 'soc2' })).status, 400);
  for (const text of ['@worker is done.', '`@worker` is done.', '```\n@lead\n```'])
    assert.match(
      (await lead('POST', '/api/digest', { text })).body.error,
      /cannot hold an @name, not even in code/,
      text,
    );
  for (const text of ['The flag is ` on.', '```\nnpm test', '~~~ open'])
    assert.match(
      (await lead('POST', '/api/digest', { text })).body.error,
      /must close every code span and fence/,
      text,
    );
  for (const text of ['Mail jane@example.com.', 'Bumped `@types/node`.', 'Ran ``a ` b``.', '```\nnpm test\n```'])
    assert.equal((await lead('POST', '/api/digest', { text })).status, 201, text);
  assert.deepEqual((await worker('GET', '/api/digest')).body, [], 'a worker does not read the direct chat');
  assert.equal(app.digestWindow.list().length, 4);
});

// Items are checked one by one but posted together, under room names that are free text; the posted digest must
// still wake nobody.
test('a digest mentions no one, whatever its items and room names are', async (t) => {
  const { app, lead, user, clock } = await team(t);
  const room = await user('POST', '/api/conversations', {
    kind: 'room',
    id: 'ask',
    name: 'Ask @lead later\nor @worker',
    from: 'lead',
    members: [],
  });
  assert.equal(room.status, 201, JSON.stringify(room.body));
  assert.equal((await hold(app, lead, 'soc2', 'The flag is ` on.')).status, 400);
  assert.equal((await hold(app, lead, 'soc2', '`@lead` can merge it.')).status, 400);
  assert.equal((await hold(app, lead, 'ask', 'The flag is `on`.')).status, 201);
  assert.equal((await hold(app, lead, 'ask', '`npm test` passed; the lead can merge.')).status, 201);
  await clock.advance(40 * MINUTE, app.digestWindow);
  const [message] = digests(app);
  assert.deepEqual(message.mentions, []);
  assert.deepEqual(app.store.inbox('lead'), []);
  assert.deepEqual(app.store.inbox('worker'), []);
  assert.match(message.text, /^\*\*Ask @\u2060lead later or @\u2060worker\*\* · `ask`$/m);
});

test('a batch ID that a message already has fails the pass instead of counting the batch as delivered', async (t) => {
  const { app, lead, user, clock } = await team(t);
  await hold(app, lead, 'soc2', 'PR 54 is ready for your merge.');
  const taken = '00000000-0000-4000-8000-000000000000';
  app.store.addMessage(transportIdOf(taken), 'system', 'An older digest.', 'dm-lead');
  const original = crypto.randomUUID;
  let calls = 0;
  t.mock.method(crypto, 'randomUUID', () => (calls++ ? original() : taken));
  syncBuiltinESMExports();
  t.after(() => {
    crypto.randomUUID = original;
    syncBuiltinESMExports();
  });
  const logged = t.mock.method(console, 'error', () => {});
  await clock.advance(40 * MINUTE, app.digestWindow);
  assert.equal(calls, 1);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /Digest batch ID 0{8}-.* is already in use/);
  assert.equal((await user('GET', '/api/digest')).body.length, 1, 'the item stays held');
  assert.equal(digests(app).length, 1, 'only the older digest is there');
  await clock.advance(RECHECK_MS, app.digestWindow);
  const posted = digests(app).filter((message) => message.text.startsWith('Digest:'));
  assert.equal(posted.length, 1, 'the next pass posts it under a new batch ID');
  assert.match(posted[0].text, /PR 54/);
  assert.deepEqual((await user('GET', '/api/digest')).body, []);
});

test('the window is configurable, divides the day, and starts at UTC midnight', async (t) => {
  assert.equal(windowEnd(Date.parse('2026-12-11T13:20:00Z'), 60), Date.parse('2026-12-11T14:00:00Z'));
  assert.equal(windowEnd(Date.parse('2026-12-11T14:00:00Z'), 60), Date.parse('2026-12-11T15:00:00Z'));
  assert.equal(windowEnd(Date.parse('2026-12-11T13:20:00Z'), 15), Date.parse('2026-12-11T13:30:00Z'));
  assert.equal(windowEnd(Date.parse('2026-12-11T13:20:00Z'), 1440), Date.parse('2026-12-12T00:00:00Z'));
  assert.equal(transportIdOf('0a1b2c3d'), 'digest:0a1b2c3d');

  const dir = await shortTempDir(t, 'digest-config');
  const config = async (value) => {
    const file = join(dir, `config-${Math.random()}.json`);
    await writeFile(file, JSON.stringify(value));
    return loadConfig(file);
  };
  assert.deepEqual((await config({ digest: { everyMinutes: 30 } })).digest, { everyMinutes: 30 });
  await assert.rejects(config({ digest: { everyMinutes: 7 } }), /divides 1440/);
  await assert.rejects(config({ digest: { everyMinutes: 0 } }), /divides 1440/);
  await assert.rejects(config({ digest: { every: 30 } }), /unknown keys every/);

  const { app, lead, clock } = await team(t, { everyMinutes: 15 });
  const item = await hold(app, lead, 'soc2', 'PR 54 is ready for your merge.');
  assert.equal(item.body.dueAt, '2026-12-11T13:30:00.000Z');
  await clock.advance(10 * MINUTE, app.digestWindow);
  assert.equal(digests(app).length, 1);
});

test('say --digest holds the text for the direct chat and refuses what must not wait', async (t) => {
  const { app, url } = await team(t);
  const token = app.identity.issue('lead');
  const env = { MU_URL: url, MU_AGENT_ID: 'lead', MU_TOKEN: token, MU_CONVERSATION_ID: 'soc2' };
  const held = await main(['say', '--digest', 'PR 54 is ready for your merge.'], env);
  assert.equal(held.text, 'PR 54 is ready for your merge.');
  assert.equal(held.conversationId, 'dm-lead');
  assert.deepEqual(
    (await main(['digest', 'list'], env)).map((item) => item.id),
    [held.id],
  );
  for (const extra of [
    ['--choices', 'Yes|No'],
    ['--conversation', 'dm-lead'],
    ['--html', 'page.html'],
    ['--image', 'shot.png'],
  ])
    await assert.rejects(main(['say', '--digest', ...extra, 'Merge it?'], env), /say --digest takes no/);
  await assert.rejects(main(['say', '--digest', '--room', 'soc2', 'Done.'], env), /say --digest takes no --room:/);
  assert.deepEqual(digests(app), []);

  // A service that runs code from before the digest answers its route with 404.
  const old = createServer((_request, response) => {
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found' }));
  });
  const port = await freePort();
  await new Promise((resolve) => old.listen(port, '127.0.0.1', () => resolve(undefined)));
  t.after(() => old.close());
  const stale = { ...env, MU_URL: `http://127.0.0.1:${port}` };
  for (const command of [
    ['say', '--digest', 'Done.'],
    ['digest', 'list'],
  ])
    await assert.rejects(
      main(command, stale),
      /Not found: the running Mu service has no digest yet, so Mu must restart/,
    );
});

const heldItem = (id, roomId, text, dueAt = '2026-12-11T14:00:00.000Z') => ({
  id,
  conversationId: 'dm-lead',
  roomId,
  from: 'lead',
  text,
  createdAt: '2026-12-11T13:20:00.000Z',
  dueAt,
});

test('the direct chat shows what is held in a note beside the message count, with the items by room', async (t) => {
  const ui = await fixture(t);
  ui.click('.rail-link[data-view="chat"]');
  await ui.settle();
  ui.$('#conversation-list [data-conversation="dm-lead"]').click();
  await ui.settle();
  const note = ui.$('#conversation-digest');
  assert.equal(note.hidden, true);

  const clock = new ui.window.Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const held = {
    ...initialState(),
    digest: [
      heldItem('dig-00000001', 'room-a', 'PR 54 is ready for your merge.'),
      heldItem('dig-00000002', 'dm-lead', 'The nightly build is green.'),
    ],
  };
  ui.update(held);
  await ui.settle();
  const at = clock.format(new Date('2026-12-11T14:00:00.000Z'));
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, `2 updates held for ${at}`);
  assert.equal(note.getAttribute('popovertarget'), 'conversation-digest-list');
  assert.equal(
    ui.$('#conversation-digest-hint').textContent,
    `The lead can include them in its reply if you write here; Mu posts any still held at ${at}.`,
  );
  const rows = () =>
    [...ui.window.document.querySelectorAll('#conversation-digest-rows .reminder-row')].map((row) => [
      row.querySelector('.reminder-meta').textContent,
      row.querySelector('.reminder-text').textContent,
    ]);
  assert.deepEqual(rows(), [
    ['Review changes', 'PR 54 is ready for your merge.'],
    ['From this chat', 'The nightly build is green.'],
  ]);

  ui.$('#conversation-digest-rows .reminder-where').click();
  await ui.settle();
  assert.equal(ui.$('#chat-title').textContent, 'Review changes', 'the room name opens the room');
  assert.equal(note.hidden, true, 'a room shows no digest note');

  ui.$('#conversation-list [data-conversation="dm-lead"]').click();
  await ui.settle();
  assert.equal(note.hidden, false);
  ui.update({ ...held, digest: [held.digest[1]] });
  await ui.settle();
  assert.equal(note.textContent, `1 update held for ${at}`);
  ui.update({ ...held, digest: [] });
  await ui.settle();
  assert.equal(note.hidden, true, 'a posted item leaves the note');
  assert.deepEqual(ui.consoleErrors, []);
});
