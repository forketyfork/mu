import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { marked } from 'marked';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { sanitizeMarkdown } from '../public/markdown-core.js';
import { createApp, ROOT } from '../src/server.mjs';
import { main } from '../src/cli.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, shortTempDir, listenLocal, temporaryMuHome } from './isolation.mjs';
import { formatAge } from '../public/model.js';
import { createdAt, fixture, initialState, settle } from './ui-fixture.mjs';

class FakeChat extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.state = { connected: true };
  }
  async start() {}
  async connect() {}
  close() {}
  async syncConversation() {}
  async send(from, text, conversationId) {
    return this.options.onMessage(crypto.randomUUID(), from, text, conversationId);
  }
}

async function team(t, port) {
  const dataDir = await shortTempDir(t, 'waiting');
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir,
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  t.after(() => app.close());
  const as = (headers) => async (method, path, data) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const user = as(userHeaders(app));
  const made = await user('POST', '/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(
    (
      await user('POST', '/api/conversations', {
        kind: 'room',
        id: 'work',
        name: 'Work',
        from: 'lead',
        members: [],
        sourceConversationId: 'dm-lead',
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await user('POST', '/api/agents', {
        id: 'worker',
        role: 'worker',
        adapter: 'claude',
        cwd: ROOT,
        task: '',
        conversationId: 'work',
        from: 'lead',
      })
    ).status,
    201,
  );
  app.store.updateAgent('worker', { status: 'stopped' });
  const task = (
    await user('POST', '/api/tasks', {
      title: 'Fix the release issue',
      conversationId: 'work',
      agentIds: ['worker'],
      from: 'lead',
    })
  ).body;
  const turn = (id) => as({ 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue(id)}` });
  return { app, user, task, lead: turn('lead'), worker: turn('worker') };
}

test('only the lead changes the waiting list; the user and workers can read it', async (t) => {
  const { app, user, lead, worker, task } = await team(t, await freePort());
  const card = await lead('POST', '/api/waiting', {
    text: 'Release 1.2 waiting for your approval to push',
    taskId: task.id,
  });
  assert.equal(card.status, 201);
  assert.match(card.body.id, /^wait-[a-f0-9]{8}$/);

  assert.equal((await worker('POST', '/api/waiting', { text: 'Worker adds a card', taskId: task.id })).status, 403);
  assert.equal((await worker('DELETE', `/api/waiting/${card.body.id}`, {})).status, 403);
  assert.equal((await user('POST', '/api/waiting', { text: 'User adds a card', taskId: task.id })).status, 403);
  assert.equal(
    (await user('POST', '/api/waiting', { text: 'User acts as the managed worker', taskId: task.id, from: 'worker' }))
      .status,
    403,
  );
  assert.deepEqual(
    app.waiting.list().map((item) => item.text),
    ['Release 1.2 waiting for your approval to push'],
  );

  for (const read of [user, worker])
    assert.deepEqual(
      (await read('GET', '/api/waiting')).body.map((item) => item.text),
      [card.body.text],
    );
  assert.deepEqual(
    (await user('GET', '/api/state')).body.waiting.map((item) => item.id),
    [card.body.id],
  );

  assert.equal((await lead('DELETE', `/api/waiting/${card.body.id}`, {})).status, 200);
  assert.equal((await lead('DELETE', `/api/waiting/${card.body.id}`, {})).status, 404);
  assert.deepEqual(app.waiting.list(), []);
});

test('the user dismisses a card, and the lead is told in the direct chat', async (t) => {
  const { app, user, lead, worker, task } = await team(t, await freePort());
  const linked = await lead('POST', '/api/waiting', { text: 'Release 1.2 waiting for your go-ahead', taskId: task.id });
  const unlinked = await lead('POST', '/api/waiting', { text: 'Naming of the project waiting for your choice' });
  const before = app.store.messages(50, 'dm-lead').length;

  assert.equal((await worker('DELETE', `/api/waiting/${linked.body.id}`, {})).status, 403);
  assert.equal(app.store.messages(50, 'dm-lead').length, before, 'a refused request tells nobody');
  assert.equal((await user('DELETE', '/api/waiting/wait-00000000', {})).status, 404);

  assert.deepEqual((await user('DELETE', `/api/waiting/${linked.body.id}`, {})).body, { ok: true });
  assert.deepEqual(
    app.waiting.list().map((card) => card.id),
    [unlinked.body.id],
  );
  const notice = app.store.messages(50, 'dm-lead').at(-1);
  assert.equal(app.store.messages(50, 'dm-lead').length, before + 1);
  assert.equal(notice.from, 'system');
  assert.deepEqual(notice.mentions, ['lead']);
  assert.match(notice.text, /dismissed a "Waiting for you" card/);
  assert.ok(notice.text.includes('Release 1.2 waiting for your go-ahead'));
  assert.ok(notice.text.includes(`\`${task.id}\``), 'the task of the card is named');
  assert.equal((await user('DELETE', `/api/waiting/${linked.body.id}`, {})).status, 404);
  assert.equal(app.store.messages(50, 'dm-lead').length, before + 1, 'a card is dismissed once');

  assert.equal((await user('DELETE', `/api/waiting/${unlinked.body.id}`, {})).status, 200);
  const second = app.store.messages(50, 'dm-lead').at(-1);
  assert.ok(second.text.includes('Naming of the project waiting for your choice'));
  assert.equal(second.text.includes('task-'), false, 'a card without a task names none');
});

test('two dismissals of one card at once tell the lead once', async (t) => {
  const { app, user, lead } = await team(t, await freePort());
  const card = await lead('POST', '/api/waiting', { text: 'Release waiting for your go-ahead' });
  const before = app.store.messages(50, 'dm-lead').length;
  const statuses = (await Promise.all([1, 2].map(() => user('DELETE', `/api/waiting/${card.body.id}`, {})))).map(
    (reply) => reply.status,
  );
  assert.deepEqual(statuses.sort(), [200, 404]);
  assert.equal(app.store.messages(50, 'dm-lead').length, before + 1);
});

test('a card stays when the lead cannot be told, and the user sees why', async (t) => {
  const { app, user, lead } = await team(t, await freePort());
  const card = await lead('POST', '/api/waiting', { text: 'Release waiting for your go-ahead' });
  const { createWaiting } = await import('../src/waiting.mjs');
  const failing = createWaiting({
    store: app.store,
    tasks: app.tasks,
    memberOf: () => true,
    notify: async () => {
      throw new Error('The chat is down');
    },
  });
  await assert.rejects(failing.dismiss(card.body.id), /The chat is down/);
  assert.equal(app.waiting.list().length, 1);
  assert.equal((await user('DELETE', `/api/waiting/${card.body.id}`, {})).status, 200, 'it can be dismissed later');
});

test('a card the lead removes while the notice is on its way counts as dismissed', async (t) => {
  const { app, lead } = await team(t, await freePort());
  const card = await lead('POST', '/api/waiting', { text: 'Release waiting for your go-ahead' });
  const { createWaiting } = await import('../src/waiting.mjs');
  const { promise: paused, resolve: release } = Promise.withResolvers();
  const { promise: started, resolve: reached } = Promise.withResolvers();
  const service = createWaiting({
    store: app.store,
    tasks: app.tasks,
    memberOf: () => true,
    notify: async () => {
      reached();
      await paused;
    },
  });
  const dismissal = service.dismiss(card.body.id);
  await started;
  assert.deepEqual(service.remove(card.body.id, 'lead'), { ok: true });
  release();
  assert.deepEqual(await dismissal, { ok: true });
  assert.deepEqual(service.list(), []);
});

test('a dismissal that repeats after a restart, with its notice stored, tells the lead only once', async (t) => {
  const { app, user, lead } = await team(t, await freePort());
  const card = await lead('POST', '/api/waiting', { text: 'Release waiting for your go-ahead' });
  // The service stopped after storing the notice and before deleting the card, as the state below is.
  app.store.addMessage(`waiting-dismissed:${card.body.id}`, 'system', '@lead The user dismissed a card', 'dm-lead');
  assert.equal(app.waiting.list().length, 1);
  const before = app.store.messages(50, 'dm-lead').length;
  assert.equal((await user('DELETE', `/api/waiting/${card.body.id}`, {})).status, 200);
  assert.deepEqual(app.waiting.list(), []);
  assert.equal(app.store.messages(50, 'dm-lead').length, before, 'the stored notice is not posted again');
});

test('a card may link a task, which must exist and not be verified, and shows its task in the state', async (t) => {
  const { app, user, lead, task } = await team(t, await freePort());
  const text = 'Release waiting for your go-ahead';
  assert.equal((await lead('POST', '/api/waiting', { text, taskId: 'no-such-task' })).status, 404);
  assert.equal((await lead('POST', '/api/waiting', { text, taskId: 7 })).status, 400);
  const card = await lead('POST', '/api/waiting', { text, taskId: task.id });
  assert.equal(card.body.taskId, task.id);
  assert.deepEqual(
    (await user('GET', '/api/state')).body.waiting.map((item) => item.taskId),
    [task.id],
  );
  assert.equal(
    (await lead('PATCH', `/api/tasks/${task.id}`, { status: 'ready', result: 'Done', from: 'lead' })).status,
    200,
  );
  assert.equal((await user('POST', `/api/tasks/${task.id}/verify`, {})).status, 200);
  assert.equal((await lead('POST', '/api/waiting', { text, taskId: task.id })).status, 409);
  assert.equal(app.waiting.list().length, 1);
  const unlinked = await lead('POST', '/api/waiting', { text: 'Naming of the project waiting for your choice' });
  assert.equal(unlinked.status, 201);
  assert.equal(unlinked.body.taskId, null);
  assert.equal((await lead('POST', '/api/waiting', { text, taskId: null })).body.taskId, null);
});

test('a card stored before tasks were linked keeps working after the column is added', async (t) => {
  const { app } = await team(t, await freePort());
  app.store.db.exec('DROP TABLE waiting');
  app.store.db.exec('CREATE TABLE waiting (id TEXT PRIMARY KEY, text TEXT NOT NULL, createdAt TEXT NOT NULL)');
  app.store.db.prepare("INSERT INTO waiting VALUES ('wait-00000000', 'Old card', '2026-11-06T10:00:00Z')").run();
  const { createWaiting } = await import('../src/waiting.mjs');
  assert.deepEqual(
    createWaiting({ store: app.store, tasks: app.tasks, memberOf: () => true, notify: async () => {} })
      .list()
      .map((row) => ({ ...row })),
    [{ id: 'wait-00000000', text: 'Old card', taskId: null, messageId: null, createdAt: '2026-11-06T10:00:00Z' }],
  );
});

test('a card stored before messages were linkable keeps its task and gains an empty message link', async (t) => {
  const { app } = await team(t, await freePort());
  app.store.db.exec('DROP TABLE waiting');
  app.store.db.exec(
    'CREATE TABLE waiting (id TEXT PRIMARY KEY, text TEXT NOT NULL, createdAt TEXT NOT NULL, taskId TEXT)',
  );
  app.store.db
    .prepare("INSERT INTO waiting VALUES ('wait-00000000', 'Old card', '2026-11-06T10:00:00Z', 'task-1')")
    .run();
  const { createWaiting } = await import('../src/waiting.mjs');
  assert.deepEqual(
    createWaiting({ store: app.store, tasks: app.tasks, memberOf: () => true, notify: async () => {} })
      .list()
      .map((row) => ({ ...row })),
    [{ id: 'wait-00000000', text: 'Old card', taskId: 'task-1', messageId: null, createdAt: '2026-11-06T10:00:00Z' }],
  );
});

test('a card may link a message the lead reads, which the state and the list return', async (t) => {
  const { app, user, lead, task } = await team(t, await freePort());
  const text = 'Release waiting for your go-ahead';
  const question = app.store.addMessage('ask-1', 'lead', 'May I push the release?', 'work');
  const secret = app.store.addMessage('secret-1', 'user', 'Private note', 'dm-worker');
  assert.equal(app.store.conversation('dm-worker')?.members.includes('lead') ?? false, false);

  for (const messageId of [0, -1, 1.5, '12', true])
    assert.equal((await lead('POST', '/api/waiting', { text, messageId })).status, 400, String(messageId));
  assert.equal((await lead('POST', '/api/waiting', { text, messageId: 999_999 })).status, 404);
  assert.equal((await lead('POST', '/api/waiting', { text, messageId: secret.id })).status, 404);
  assert.deepEqual(app.waiting.list(), []);

  const card = await lead('POST', '/api/waiting', { text, messageId: question.id });
  assert.equal(card.status, 201, JSON.stringify(card.body));
  assert.equal(card.body.messageId, question.id);
  assert.equal(card.body.taskId, null);
  const both = await lead('POST', '/api/waiting', { text, messageId: question.id, taskId: task.id });
  assert.deepEqual([both.body.messageId, both.body.taskId], [question.id, task.id]);
  assert.equal((await lead('POST', '/api/waiting', { text })).body.messageId, null);
  for (const read of [user, lead])
    assert.deepEqual(
      (await read('GET', '/api/waiting')).body.map((item) => item.messageId),
      [question.id, question.id, null],
    );
  assert.deepEqual(
    (await user('GET', '/api/state')).body.waiting.map((item) => item.messageId),
    [question.id, question.id, null],
  );
});

test('the lead relinks a card without recreating it, and the links change one at a time', async (t) => {
  const { app, user, lead, worker, task } = await team(t, await freePort());
  const first = app.store.addMessage('ask-1', 'lead', 'May I push?', 'work');
  const second = app.store.addMessage('ask-2', 'lead', 'May I push now?', 'work');
  const card = (await lead('POST', '/api/waiting', { text: 'Release waiting', taskId: task.id })).body;
  const other = (await lead('POST', '/api/waiting', { text: 'Naming waiting' })).body;
  const patch = (body, caller = lead, id = card.id) => caller('PATCH', `/api/waiting/${id}`, body);

  assert.deepEqual((await patch({ messageId: first.id })).body, { ...card, messageId: first.id });
  assert.equal(app.waiting.list()[0].taskId, task.id, 'a link that is not given stays');
  assert.equal((await patch({ messageId: second.id, taskId: null })).body.taskId, null);
  assert.deepEqual(
    app.waiting.list().map((item) => [item.id, item.text, item.taskId, item.messageId, item.createdAt]),
    [
      [card.id, card.text, null, second.id, card.createdAt],
      [other.id, other.text, null, null, other.createdAt],
    ],
    'text, age and place in the list stay; the other card is untouched',
  );
  assert.equal((await patch({ messageId: null })).body.messageId, null);

  assert.equal((await patch({})).status, 400, 'nothing to change');
  assert.equal((await patch({ messageId: 'x' })).status, 400);
  assert.equal((await patch({ messageId: 999_999 })).status, 404);
  assert.equal((await patch({ taskId: 'no-such-task' })).status, 404);
  assert.equal((await patch({ messageId: first.id }, lead, 'wait-00000000')).status, 404);
  assert.equal((await patch({ messageId: first.id }, worker)).status, 403);
  assert.equal((await patch({ messageId: first.id }, user)).status, 403);
  assert.equal((await patch({ text: 'New text', messageId: first.id })).body.text, 'Release waiting', 'the text stays');

  assert.equal(
    (await lead('PATCH', `/api/tasks/${task.id}`, { status: 'ready', result: 'Done', from: 'lead' })).status,
    200,
  );
  assert.equal((await user('POST', `/api/tasks/${task.id}/verify`, {})).status, 200);
  assert.equal((await patch({ taskId: task.id })).status, 409);
  assert.equal(app.waiting.list()[0].messageId, first.id, 'a refused update changes nothing');
});

test('the dismissal notice names the message of the card', async (t) => {
  const { app, user, lead } = await team(t, await freePort());
  const question = app.store.addMessage('ask-1', 'lead', 'May I push?', 'work');
  const card = await lead('POST', '/api/waiting', { text: 'Release waiting', messageId: question.id });
  assert.equal((await user('DELETE', `/api/waiting/${card.body.id}`, {})).status, 200);
  assert.ok(app.store.messages(50, 'dm-lead').at(-1).text.includes(`(message \`#${question.id}\`)`));
});

test('card text must be one plain sentence without PR numbers, links, or task IDs', async (t) => {
  const { app, lead, task } = await team(t, await freePort());
  const rejected = [
    'Waiting for approval of PR #123',
    'Approve https://github.com/org/repo/pull/9',
    `Waiting for approval to push ${task.id}`,
    `Waiting for approval to push ${task.id.toUpperCase()}`,
    'Two\nlines',
    '   ',
    'x'.repeat(201),
  ];
  for (const text of rejected)
    assert.equal((await lead('POST', '/api/waiting', { text, taskId: task.id })).status, 400, text);
  assert.equal((await lead('POST', '/api/waiting', {})).status, 400);
  assert.deepEqual(app.waiting.list(), []);
  assert.equal(
    (await lead('POST', '/api/waiting', { text: '  Release 1.2 waiting for your approval to push  ', taskId: task.id }))
      .body.text,
    'Release 1.2 waiting for your approval to push',
  );
});

test('the CLI sends waiting commands as the calling agent', async (t) => {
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
  const env = { MU_URL: `http://127.0.0.1:${port}`, MU_AGENT_ID: 'lead', MU_TOKEN: 'a'.repeat(64) };
  await main(['waiting', 'add', '--task-id', 'task-42', '--text', 'Release waiting for your go-ahead'], env);
  await main(['waiting', 'add', '--text', 'No task'], env);
  await main(['waiting', 'add', '--message-id', '4312', '--text', 'Asked in a message'], env);
  await main(['waiting', 'update', '--id', 'wait-1a2b3c4d', '--message-id', '4312'], env);
  await main(['waiting', 'update', '--id', 'wait-1a2b3c4d', '--message-id', 'none', '--task-id', 'task-42'], env);
  await main(['waiting', 'update', '--id', 'wait-1a2b3c4d', '--task-id', 'none'], env);
  await main(['waiting', 'list'], env);
  await main(['waiting', 'remove', '--id', 'wait-1a2b3c4d'], env);
  const sent = calls.length;
  await assert.rejects(main(['waiting', 'add', '--message-id', 'abc', '--text', 'x'], env), /--message-id/);
  await assert.rejects(main(['waiting', 'add', '--message-id', '0', '--text', 'x'], env), /--message-id/);
  await assert.rejects(main(['waiting', 'update', '--id', 'wait-1a2b3c4d'], env), /--task-id or --message-id/);
  assert.equal(calls.length, sent, 'a refused command sends nothing');
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/api/waiting',
      body: { text: 'Release waiting for your go-ahead', taskId: 'task-42', from: 'lead' },
    },
    { method: 'POST', path: '/api/waiting', body: { text: 'No task', from: 'lead' } },
    { method: 'POST', path: '/api/waiting', body: { text: 'Asked in a message', messageId: 4312, from: 'lead' } },
    { method: 'PATCH', path: '/api/waiting/wait-1a2b3c4d', body: { messageId: 4312, from: 'lead' } },
    { method: 'PATCH', path: '/api/waiting/wait-1a2b3c4d', body: { taskId: 'task-42', messageId: null, from: 'lead' } },
    { method: 'PATCH', path: '/api/waiting/wait-1a2b3c4d', body: { taskId: null, from: 'lead' } },
    { method: 'GET', path: '/api/waiting', body: undefined },
    { method: 'DELETE', path: '/api/waiting/wait-1a2b3c4d', body: { from: 'lead' } },
  ]);
});

const withCards = (cards, at = createdAt) => ({
  ...initialState(),
  waiting: cards.map((text, index) => ({ id: `wait-0000000${index}`, text, taskId: 'task-a', createdAt: at })),
});

const sentAsUser = (ui) =>
  ui.requests
    .filter((request) => request.options?.method === 'DELETE')
    .map((request) => ({ path: request.path, body: request.options.body }));

test('the dashboard lists cards above the metrics and hides the section when none are waiting', async (t) => {
  const empty = await fixture(t);
  assert.equal(empty.$('#waiting-section').hidden, true);
  const ui = await fixture(t, {
    initial: withCards(['Release 1.2 waiting for your approval to push', 'Release waiting for your go-ahead']),
  });
  assert.equal(ui.$('#waiting-section').hidden, false);
  assert.equal(ui.$('#waiting-count').textContent, '2');
  assert.deepEqual(
    [...ui.window.document.querySelectorAll('.waiting-text')].map((card) => card.textContent),
    ['Release 1.2 waiting for your approval to push', 'Release waiting for your go-ahead'],
  );
  assert.ok(
    ui.$('#waiting-section').compareDocumentPosition(ui.$('.metrics')) & ui.window.Node.DOCUMENT_POSITION_FOLLOWING,
  );
  ui.update(withCards([]));
  assert.equal(ui.$('#waiting-section').hidden, true);
});

test('clicking a card opens the lead chat with a quote line and the cursor on the next line', async (t) => {
  const ui = await fixture(t, { initial: withCards(['Release 1.2 waiting for your approval to push']) });
  ui.click('[data-conversation="room-a"]');
  ui.click('[data-view="workspace"]');
  ui.click('.waiting-text');
  const input = ui.$('#message-input');
  assert.equal(ui.$('#team-chat').hidden, false);
  assert.equal(ui.$('#chat-title').textContent.includes('lead'), true);
  assert.equal(input.value, '> Re: Release 1.2 waiting for your approval to push\n\n');
  assert.equal(input.selectionStart, input.value.length);
  assert.equal(input.selectionEnd, input.value.length);
  assert.equal(ui.window.document.activeElement, input);
});

test('a card keeps the draft already typed in the lead chat above its quote', async (t) => {
  const ui = await fixture(t, { initial: withCards(['Release waiting for your go-ahead']) });
  ui.click('[data-view="chat"]');
  ui.click('[data-conversation="dm-lead"]');
  ui.$('#message-input').value = 'Half-typed note';
  ui.click('[data-view="workspace"]');
  ui.click('.waiting-text');
  assert.equal(ui.$('#message-input').value, 'Half-typed note\n\n> Re: Release waiting for your go-ahead\n\n');
});

test('each card has a task icon that names the task on hover and reveals the task on click', async (t) => {
  const ui = await fixture(t, { initial: withCards(['Release waiting for your go-ahead']) });
  const icon = ui.$('.waiting-task');
  assert.equal(icon.title, 'Review changes');
  assert.equal(icon.getAttribute('aria-label'), 'Open task: Review changes');
  ui.click('[data-view="chat"]');
  icon.click();
  assert.equal(ui.$('#workspace').hidden, false);
  assert.equal(ui.$('.task-card.revealed').dataset.task, 'task-a');
});

test('a card that links a message opens it in its conversation, beside the task icon', async (t) => {
  const state = withCards(['Release waiting for your go-ahead']);
  state.waiting[0].messageId = 2;
  const ui = await fixture(t, { initial: state });
  const [message, task] = ui.window.document.querySelectorAll('.waiting-message, .waiting-task');
  assert.equal(message.classList.contains('waiting-message'), true);
  assert.equal(message.getAttribute('aria-label'), 'Open the message that asks this');
  assert.equal(task.getAttribute('aria-label'), 'Open task: Review changes');
  ui.click('[data-view="workspace"]');
  message.click();
  await settle();
  const target = ui.$('#messages [data-message="2"]');
  assert.ok(target, 'the conversation of the message is open');
  assert.ok(target.classList.contains('revealed'));
  assert.equal(ui.scrolls.at(-1).element, target);
});

test('a card that links only a message shows the message icon and no task icon', async (t) => {
  const state = withCards(['Naming waiting for your choice']);
  state.waiting[0].taskId = null;
  state.waiting[0].messageId = 1;
  const ui = await fixture(t, { initial: state });
  assert.equal(ui.$('.waiting-task'), null);
  assert.ok(ui.$('.waiting-message'));
});

test('a card without a known task shows no icon but still replies', async (t) => {
  const state = withCards(['Old card']);
  state.waiting[0].taskId = null;
  const ui = await fixture(t, { initial: state });
  assert.equal(ui.$('.waiting-task'), null);
  assert.ok(ui.$('.waiting-text'));
});

test('a reply typed after the prefill renders outside the quote, which a single newline would not', async (t) => {
  const ui = await fixture(t, { initial: withCards(['Release 1.2 waiting for your approval to push']) });
  ui.click('.waiting-text');
  const prefill = ui.$('#message-input').value;
  const render = (source) => {
    const window = new JSDOM('').window;
    const container = window.document.createElement('div');
    container.innerHTML = sanitizeMarkdown(source, { parse: marked.parse, sanitize: createDOMPurify(window).sanitize });
    return container;
  };
  const sent = render(`${prefill}Yes, push it.`);
  assert.equal(
    sent.querySelector('blockquote').textContent.trim(),
    'Re: Release 1.2 waiting for your approval to push',
  );
  assert.equal(sent.querySelector('blockquote').textContent.includes('Yes, push it.'), false);
  assert.equal(sent.querySelector('blockquote + p').textContent, 'Yes, push it.');
  const lazy = render(`${prefill.trimEnd()}\nYes, push it.`);
  assert.equal(
    lazy.querySelector('blockquote').textContent.includes('Yes, push it.'),
    true,
    'one newline folds the reply into the quote',
  );
});

test('formatAge gives the largest whole unit and never a negative age', () => {
  const now = Date.parse('2026-11-10T12:00:00Z');
  const ago = (ms) => formatAge(new Date(now - ms).toISOString(), now);
  assert.equal(ago(30_000), 'just now');
  assert.equal(ago(-5 * 60_000), 'just now');
  assert.equal(ago(5 * 60_000), '5 min');
  assert.equal(ago(59 * 60_000 + 59_000), '59 min');
  assert.equal(ago(60 * 60_000), '1 h');
  assert.equal(ago(23 * 3_600_000 + 59 * 60_000), '23 h');
  assert.equal(ago(24 * 3_600_000), '1 d');
  assert.equal(ago(9 * 24 * 3_600_000 + 5_000), '9 d');
});

test('each card shows how long it has waited', async (t) => {
  const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const state = withCards(['Release waiting for your go-ahead', 'Naming waiting for your choice']);
  state.waiting[0].createdAt = hoursAgo(3);
  state.waiting[1].createdAt = hoursAgo(24 * 8);
  const ui = await fixture(t, { initial: state });
  assert.deepEqual(
    [...ui.window.document.querySelectorAll('.waiting-age')].map((age) => age.textContent),
    ['3 h', '8 d'],
  );
  assert.match(ui.$('.waiting-age').title, /^Waiting since /);
});

test('Done dismisses a card through the API without opening the chat, and the stream removes it', async (t) => {
  const ui = await fixture(t, { initial: withCards(['Release waiting for your go-ahead', 'Naming waiting for you']) });
  ui.click('[data-view="workspace"]');
  const done = ui.window.document.querySelectorAll('.waiting-done');
  assert.deepEqual(
    [...done].map((button) => [button.textContent, button.getAttribute('aria-label')]),
    [
      ['', 'Done'],
      ['', 'Done'],
    ],
  );
  assert.ok(done[0].title, 'the icon button keeps a tooltip');
  done[1].click();
  await settle();
  assert.deepEqual(sentAsUser(ui), [{ path: '/api/waiting/wait-00000001', body: '{}' }]);
  assert.equal(done[1].disabled, true, 'a second click is refused while the card is going');
  assert.equal(ui.$('#message-input').value, '', 'dismissing is not replying');
  ui.update(withCards(['Release waiting for your go-ahead']));
  assert.deepEqual(
    [...ui.window.document.querySelectorAll('.waiting-text')].map((card) => card.textContent),
    ['Release waiting for your go-ahead'],
  );
});

test('a refused dismissal keeps the card and says why', async (t) => {
  const ui = await fixture(t, {
    initial: withCards(['Release waiting for your go-ahead']),
    route: (path, options) =>
      options?.method === 'DELETE'
        ? Response.json({ error: 'Waiting card was removed meanwhile' }, { status: 409 })
        : null,
  });
  ui.$('.waiting-done').click();
  await settle();
  assert.equal(ui.$('#page-error').hidden, false);
  assert.match(ui.$('#page-error').textContent, /Could not dismiss the card: Waiting card was removed meanwhile/);
  assert.equal(ui.$('.waiting-done').disabled, false);
  assert.ok(ui.$('.waiting-text'));
});
