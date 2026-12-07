import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createApp, ROOT } from '../src/server.mjs';
import { main } from '../src/cli.mjs';
import { RECHECK_MS, formatDelay, formatTime, parseTime, transportIdOf } from '../src/reminders.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, listenLocal, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { fixture, initialState } from './ui-fixture.mjs';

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
  const { app, lead, worker, clock } = await team(t);
  const created = await remind(lead, utc(START + HOUR));
  assert.equal((await worker('DELETE', `/api/reminders/${created.body.id}`, {})).status, 403);
  const cancelled = await lead('DELETE', `/api/reminders/${created.body.id}`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.cancelledBy, 'lead');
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
  await main(['reminder', 'list'], env);
  await main(['reminder', 'cancel', '--id', 'rem-1a2b3c4d'], env);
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
    { method: 'GET', path: '/api/reminders', body: undefined },
    { method: 'DELETE', path: '/api/reminders/rem-1a2b3c4d', body: { from: 'lead' } },
  ]);
});

const pendingReminder = (id, due, agentId = 'lead') => ({
  id,
  dueAt: '2026-12-07T19:40:00.000Z',
  zone: '+01:00',
  due,
  conversationId: 'room-a',
  agentId,
  text: `Check ${id}`,
  createdBy: 'lead',
  createdAt: '2026-12-07T12:00:00.000Z',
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
  assert.equal(note.title, '2026-12-07 20:40 +01:00 for lead: Check rem-00000001');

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
