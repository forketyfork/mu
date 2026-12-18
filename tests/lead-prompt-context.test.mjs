import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { temporaryMuHome } from './isolation.mjs';
import { Runner } from '../src/runner.mjs';
import { readTurn } from '../src/adapters.mjs';
import { CodexRollouts } from '../src/codex-rollout.mjs';
import { Store } from '../src/store.mjs';
import { createDigest } from '../src/digest.mjs';
import { ROOT } from '../src/server.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { testIdentity } from './identity-fixture.mjs';
import { until } from './wait.mjs';

async function runnerFor(t, store, options = {}) {
  const sent = [];
  const chat = {
    state: { connected: true },
    async send(from, text, conversationId, meta) {
      sent.push(text);
      return store.addMessage(`sent-${sent.length}`, from, text, conversationId, meta);
    },
  };
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity: testIdentity(t),
    store,
    chat,
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    codexRollouts: new CodexRollouts(join(ROOT, '.tmp/no-codex-home')),
    pricing: offlinePricing(),
    ...options,
  });
  t.after(async () => {
    runner.close();
    await until(() => !runner.active.size);
    store.close();
  });
  return { runner, sent };
}

function leadOutput(format, text) {
  return readTurn(format, format === 'text' ? text : JSON.stringify({ type: 'result', result: text }));
}

async function turn(runner, store, id, text) {
  store.addMessage(id, 'user', text, 'dm-lead');
  runner.kick();
  await until(() => !runner.active.size && store.agent('lead').status === 'idle');
}

test('lead prompts list only active tasks with no waiting card and no working or blocked workers', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  for (const [id, status] of [
    ['idle-worker', 'idle'],
    ['done-worker', 'done'],
    ['stopped-worker', 'stopped'],
    ['working-worker', 'working'],
    ['blocked-worker', 'blocked'],
  ]) {
    store.createAgent({ id, role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
    store.updateAgent(id, { status });
  }
  const taskContext = () => ({
    tasks: [
      {
        id: 'quiet-task',
        title: 'Review the completed result',
        status: 'active',
        agentIds: ['idle-worker', 'done-worker', 'stopped-worker'],
      },
      { id: 'waiting-task', title: 'Has an open decision', status: 'active', agentIds: ['idle-worker'] },
      { id: 'working-task', title: 'Still running', status: 'active', agentIds: ['working-worker'] },
      { id: 'blocked-task', title: 'Worker is blocked', status: 'active', agentIds: ['blocked-worker'] },
      { id: 'ready-task', title: 'Already marked ready', status: 'ready', agentIds: ['idle-worker'] },
      { id: 'unassigned-task', title: 'No workers assigned', status: 'active', agentIds: [] },
      ...Array.from({ length: 25 }, (_, index) => ({
        id: `bulk-task-${String(index).padStart(2, '0')}`,
        title: `Bulk task ${index}`,
        status: 'active',
        agentIds: [],
      })),
    ],
    waiting: [{ id: 'wait-00000001', text: 'Open decision', taskId: 'waiting-task' }],
  });
  const { runner } = await runnerFor(t, store, { leadTaskContext: taskContext });
  const prompts = [];
  runner.execute = async (command, _agent, _message, value) => {
    prompts.push(value);
    return leadOutput(command.format, 'NO_REPLY');
  };

  await turn(runner, store, 'task-context-trigger', 'Check the work');

  assert.ok(prompts[0]);
  const prompt = prompts[0].split('Open "Waiting for you" cards')[0];
  assert.ok(prompt.includes('quiet-task — Review the completed result'));
  assert.ok(prompt.includes('unassigned-task — No workers assigned'));
  assert.ok(prompt.includes('bulk-task-17 — Bulk task 17'));
  assert.doesNotMatch(prompt, /bulk-task-18/);
  assert.ok(prompt.includes('7 more active tasks meet this condition'));
  assert.ok(prompt.includes('task list'));
  for (const id of ['waiting-task', 'working-task', 'blocked-task', 'ready-task'])
    assert.doesNotMatch(prompt, new RegExp(id));
});

test('a card that links a message in the room of a task counts as a waiting card of that task', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  store.createAgent({ id: 'idle-worker', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  store.updateAgent('idle-worker', { status: 'idle' });
  store.createConversation({ id: 'asked-room', kind: 'room', name: 'Asked', members: ['lead'] });
  store.createConversation({ id: 'quiet-room', kind: 'room', name: 'Quiet', members: ['lead'] });
  const question = store.addMessage('ask-1', 'lead', 'May I push?', 'asked-room');
  const task = (id, conversationId) => ({
    id,
    title: id,
    status: 'active',
    conversationId,
    agentIds: ['idle-worker'],
  });
  const { runner } = await runnerFor(t, store, {
    leadTaskContext: () => ({
      tasks: [task('asked-task', 'asked-room'), task('quiet-task', 'quiet-room')],
      waiting: [{ id: 'wait-00000001', text: 'Approve the push', taskId: null, messageId: question.id }],
    }),
  });
  const prompts = [];
  runner.execute = async (command, _agent, _message, value) => {
    prompts.push(value);
    return leadOutput(command.format, 'NO_REPLY');
  };
  await turn(runner, store, 'quiet-check', 'Check the work');
  const reminder = prompts[0].split('Open "Waiting for you" cards')[0];
  assert.ok(reminder.includes('quiet-task — quiet-task'));
  assert.doesNotMatch(reminder, /asked-task/);
});

test('lead turn for a user message in the direct chat lists the open waiting cards', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  const cards = Array.from({ length: 22 }, (_, index) => ({
    id: `wait-0000000${index % 10}`,
    text: `Decision ${index}`,
    taskId: index === 0 ? 'task-linked' : null,
    messageId: index === 1 ? 4312 : null,
  }));
  const { runner } = await runnerFor(t, store, { leadTaskContext: () => ({ tasks: [], waiting: cards }) });
  const prompts = [];
  runner.execute = async (command, _agent, _message, value) => {
    prompts.push(value);
    return leadOutput(command.format, 'NO_REPLY');
  };

  await turn(runner, store, 'cards-direct-user', 'Go ahead with the release');
  assert.ok(prompts[0].includes('wait-00000000 — Decision 0 (task task-linked)'));
  assert.ok(prompts[0].includes('wait-00000001 — Decision 1 (message `#4312`)\n'));
  assert.ok(prompts[0].includes('Decision 19'));
  assert.doesNotMatch(prompts[0], /Decision 20/);
  assert.ok(prompts[0].includes('2 more cards are open'));
  assert.ok(prompts[0].includes('remove it in this turn'));

  store.createConversation({ id: 'card-room', kind: 'room', name: 'Card room', members: ['lead'] });
  store.addMessage('cards-room-user', 'user', '@lead Room question', 'card-room');
  runner.kick();
  await until(() => prompts.length === 2 && !runner.active.size && store.agent('lead').status === 'idle');
  assert.doesNotMatch(prompts[1], /Open "Waiting for you" cards/);
});

test('lead turn omits the card block when there are no cards', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  let waiting = [];
  const { runner } = await runnerFor(t, store, { leadTaskContext: () => ({ tasks: [], waiting }) });
  const prompts = [];
  runner.execute = async (command, _agent, _message, value) => {
    prompts.push(value);
    return leadOutput(command.format, 'NO_REPLY');
  };

  await turn(runner, store, 'no-cards-direct', 'Hello');
  assert.doesNotMatch(prompts[0], /Open "Waiting for you" cards/);

  waiting = [{ id: 'wait-00000001', text: 'Approve the release', taskId: null }];
  await turn(runner, store, 'cards-second', 'Approved');
  assert.ok(prompts[1].includes('wait-00000001 — Approve the release\n'));
});

test('lead turns name stale service code in every conversation until the code is current again', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'claude', cwd: ROOT, task: 'Work' });
  let code = { state: 'stale', message: 'Mu runs old code: the checkout changed.' };
  const { runner } = await runnerFor(t, store, { serviceCode: async () => code });
  const prompts = [];
  runner.execute = async (command, agent, message, value) => {
    prompts.push({ agent: agent.id, value });
    const sessionId = `session-${agent.id}-${message.conversationId}`;
    return readTurn(command.format, JSON.stringify({ type: 'result', result: 'NO_REPLY', session_id: sessionId }));
  };

  await turn(runner, store, 'stale-direct', 'Hello');
  assert.ok(prompts[0].value.includes('Mu runs old code: the checkout changed. Pick the moment as mu-changes.md'));

  store.createConversation({ id: 'stale-room', kind: 'room', name: 'Stale room', members: ['lead', 'worker'] });
  store.addMessage('stale-room-worker', 'worker', '@lead Merged', 'stale-room');
  runner.kick();
  await until(() => prompts.length === 2 && !runner.active.size && store.agent('lead').status === 'idle');
  assert.ok(prompts[1].value.includes('Mu runs old code'));

  store.addMessage('stale-worker-turn', 'lead', '@worker Report', 'stale-room');
  runner.kick();
  await until(() => prompts.length === 3 && !runner.active.size && store.agent('worker').status === 'idle');
  assert.equal(prompts[2].agent, 'worker');
  assert.doesNotMatch(prompts[2].value, /Mu runs old code/);

  await turn(runner, store, 'stale-direct-again', 'Still there?');
  assert.equal(prompts[3].agent, 'lead');
  assert.ok(prompts[3].value.includes('Continue your existing session for this conversation.'));
  assert.ok(prompts[3].value.includes('Mu runs old code: the checkout changed. Pick the moment as mu-changes.md'));

  for (const state of ['current', 'unknown']) {
    code = { state, message: `Code is ${state}.` };
    await turn(runner, store, `code-${state}`, 'Again');
    assert.ok(prompts.at(-1).value.includes('Continue your existing session for this conversation.'));
    assert.doesNotMatch(prompts.at(-1).value, /Code is|mu-changes\.md in your skill/);
  }
});

test('lead direct chat carries shortened messages from other sessions and does not repeat its own replies', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  const { runner } = await runnerFor(t, store);
  const prompts = [];
  let response = 0;
  runner.execute = async (command, _agent, _message, prompt) => {
    prompts.push(prompt);
    response += 1;
    return leadOutput(command.format, `Direct response ${response}`);
  };

  store.addMessage('other-session-before-first-turn', 'lead', 'Earlier room session update', 'dm-lead');
  await turn(runner, store, 'direct-trigger-one', 'Start the direct session');
  const firstReply = store.messages(1, 'dm-lead')[0];
  assert.ok(firstReply.text.includes('Direct response 1'));
  assert.ok(prompts[0].includes('Earlier room session update'));

  store.addMessage('other-session-report', 'lead', `Room session report ${'x'.repeat(500)}`, 'dm-lead');
  await turn(runner, store, 'direct-trigger-two', 'Continue');

  assert.ok(prompts[1].includes('Messages from your other sessions posted in this direct chat since your last turn'));
  assert.ok(prompts[1].includes('Room session report'));
  assert.ok(prompts[1].includes(`${'x'.repeat(100)}…`));
  assert.doesNotMatch(prompts[1], /x{401}/);
  assert.doesNotMatch(prompts[1], /Direct response 1/);

  await turn(runner, store, 'direct-trigger-three', 'Continue again');
  assert.doesNotMatch(prompts[2], /Room session report/);
  assert.doesNotMatch(prompts[2], /Direct response 2/);
});

// Digest messages are from Mu, not a session. The direct-chat prompt therefore carries the held items itself, and a
// NO_REPLY leaves them for the window-end digest.
test('lead direct chat carries the results held for the digest once, whether or not they are posted yet', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  store.createConversation({ id: 'soc2', kind: 'room', name: 'SOC2 export', members: ['lead'] });
  let room = 'soc2';
  let now = Date.parse('2026-12-11T13:20:00Z');
  const digest = createDigest({
    store,
    chat: {
      state: { connected: true },
      on() {},
      off() {},
      send: async (from, text, conversationId, meta) =>
        store.addMessage(meta.transportId, from, text, conversationId, meta),
    },
    clock: { now: () => now, setTimeout: () => null, clearTimeout: () => {} },
    turnConversation: () => room,
    log: () => {},
  });
  const { runner } = await runnerFor(t, store, { heldForDigest: digest.heldAfter });
  await digest.start();
  t.after(() => digest.stop());
  const prompts = [];
  runner.execute = async (command, _agent, _message, prompt) => {
    prompts.push(prompt);
    return leadOutput(command.format, 'NO_REPLY');
  };
  const section = /Routine results from your other sessions for this chat[^\n]*\n((?:- .*\n)*)/;

  digest.add({ text: 'PR 54 is ready for your merge.' }, 'lead');
  digest.add({ text: `Long result ${'x'.repeat(1500)}` }, 'lead');
  await turn(runner, store, 'answer-to-digest', 'Merged 54, go on');
  const first = prompts[0].match(section)?.[1] ?? '';
  assert.match(first, /^- SOC2 export \(soc2\), (not posted yet|posted in #\d+): PR 54 is ready for your merge\.$/m);
  assert.match(first, new RegExp(`Long result ${'x'.repeat(900)}`));
  assert.doesNotMatch(first, /x{1000}/);
  assert.equal(digest.list().length, 2, 'NO_REPLY leaves unposted results held');

  await digest.settled();
  await turn(runner, store, 'next-direct-message', 'Anything else?');
  assert.doesNotMatch(prompts[1], section, 'a result is carried once');

  room = 'dm-lead';
  digest.add({ text: 'The nightly build is green.' }, 'lead');
  now = Date.parse(digest.list().at(-1).dueAt);
  await digest.deliverDue();
  store.addMessage('another-message', 'user', 'And now?', 'dm-lead');
  await digest.settled();
  const posted = store.messages(300, 'dm-lead').find((message) => message.text.startsWith('Digest:'));
  assert.ok(posted);
  assert.match(posted.text, /^Digest: /);
  runner.kick();
  await until(() => prompts.length === 3 && !runner.active.size && store.agent('lead').status === 'idle');
  assert.equal(
    prompts[2].match(section)?.[1],
    `- This chat (dm-lead), posted in #${posted.id}: The nightly build is green.\n`,
  );
});

test('a direct reply folds only verbatim results and leaves paraphrases for the window-end digest', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  store.createConversation({ id: 'soc2', kind: 'room', name: 'SOC2 export', members: ['lead'] });
  let room = 'soc2';
  let now = Date.parse('2026-12-11T13:20:00Z');
  const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
  const digest = createDigest({
    store,
    chat: {
      state: { connected: true },
      on() {},
      off() {},
      send: async (from, text, conversationId, meta) =>
        store.addMessage(meta.transportId, from, text, conversationId, meta),
    },
    clock,
    turnConversation: () => room,
    log: () => {},
  });
  const { runner } = await runnerFor(t, store, {
    heldForDigest: digest.heldAfter,
    foldDigestItems: (conversationId, ids, messageId) => digest.foldItems(conversationId, ids, messageId),
  });
  await digest.start();
  t.after(() => digest.stop());
  const prompts = [];
  runner.execute = async (command, _agent, _message, prompt) => {
    prompts.push(prompt);
    digest.add({ text: 'Arrived while the reply was running.' }, 'lead');
    return leadOutput(
      command.format,
      'PR 54 is ready for your merge. The date fix passed. The SOC2 export is awaiting approval.',
    );
  };

  digest.add({ text: 'PR 54 is ready for your merge.' }, 'lead');
  digest.add({ text: 'The SOC2 export is waiting on approval.' }, 'lead');
  room = 'dm-lead';
  await turn(runner, store, 'fold-digest', 'Anything for me?');

  assert.match(prompts[0], /full original text, repeated verbatim/);
  assert.match(prompts[0], /PR 54 is ready for your merge/);
  const reply = store.messages(1, 'dm-lead').at(-1);
  assert.equal(reply.from, 'lead');
  assert.match(reply.text, /PR 54 is ready/);
  assert.match(reply.text, /The SOC2 export is awaiting approval/);
  const delivered = digest.heldAfter('dm-lead', 0, 20).items;
  assert.equal(delivered.find((item) => item.text === 'PR 54 is ready for your merge.').foldedIn, reply.id);
  assert.equal(delivered.find((item) => item.text === 'The SOC2 export is waiting on approval.').foldedIn, null);
  assert.deepEqual(
    digest.list().map((item) => item.text),
    ['The SOC2 export is waiting on approval.', 'Arrived while the reply was running.'],
  );

  now = Date.parse(digest.list()[0].dueAt);
  await digest.deliverDue();
  assert.deepEqual(digest.list(), []);
  const fallback = store.messages(20, 'dm-lead').find((message) => message.text.startsWith('Digest:'));
  assert.ok(fallback);
  assert.match(fallback.text, /The SOC2 export is waiting on approval\./);
  assert.match(fallback.text, /Arrived while the reply was running\./);
});

test('a window-end batch already posting may also deliver a result included in a lead reply', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  let now = Date.parse('2026-12-11T13:20:00Z');
  const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
  let markBatchStarted = () => {};
  const batchStarted = new Promise((resolve) => {
    markBatchStarted = () => resolve(undefined);
  });
  let releaseBatch = () => {};
  let sentCount = 0;
  const chat = {
    state: { connected: true },
    on() {},
    off() {},
    send(from, text, conversationId, meta) {
      if (meta.transportId?.startsWith('digest:')) {
        markBatchStarted();
        return new Promise((resolve) => {
          let released = false;
          releaseBatch = () => {
            if (released) return;
            released = true;
            resolve(store.addMessage(meta.transportId, from, text, conversationId, meta));
          };
        });
      }
      return store.addMessage(`overlap-${++sentCount}`, from, text, conversationId, meta);
    },
  };
  const digest = createDigest({ store, chat, clock, log: () => {} });
  const { runner } = await runnerFor(t, store, {
    chat,
    heldForDigest: digest.heldAfter,
    foldDigestItems: (conversationId, ids, messageId) => digest.foldItems(conversationId, ids, messageId),
  });
  await digest.start();
  t.after(async () => {
    releaseBatch();
    await digest.stop();
  });

  const result = 'PR 54 is ready for your merge.';
  runner.execute = async (command) => leadOutput(command.format, result);
  digest.add({ text: result }, 'lead');
  now = Date.parse(digest.list()[0].dueAt);
  const posting = digest.deliverDue();
  await batchStarted;
  await turn(runner, store, 'reply-during-digest-post', 'Anything for me?');

  const reply = store
    .messages(20, 'dm-lead')
    .find((message) => message.from === 'lead' && message.text.includes(result));
  assert.ok(reply);
  assert.equal(digest.list().length, 1, 'the in-flight batch cannot be withdrawn or folded');

  releaseBatch();
  await posting;
  const deliveries = store.messages(20, 'dm-lead').filter((message) => message.text.includes(result));
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries.filter((message) => message.from === 'lead').length, 1);
  assert.equal(deliveries.filter((message) => message.from === 'system').length, 1);
  assert.deepEqual(digest.list(), []);
});

test('a failed direct turn leaves its results for the window-end digest', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  let now = Date.parse('2026-12-11T13:20:00Z');
  const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
  const sent = [];
  const digest = createDigest({
    store,
    chat: {
      state: { connected: true },
      on() {},
      off() {},
      send: async (from, text, conversationId, meta) => {
        sent.push(text);
        return store.addMessage(meta.transportId, from, text, conversationId, meta);
      },
    },
    clock,
    log: () => {},
  });
  const { runner } = await runnerFor(t, store, {
    heldForDigest: digest.heldAfter,
    foldDigestItems: (conversationId, ids, messageId) => digest.foldItems(conversationId, ids, messageId),
  });
  await digest.start();
  t.after(() => digest.stop());
  runner.execute = async () => {
    throw new Error('test failure');
  };

  digest.add({ text: 'The smoke test passed.' }, 'lead');
  store.addMessage('failed-digest-turn', 'user', 'Anything for me?', 'dm-lead');
  runner.kick();
  await until(() => !runner.active.size && store.agent('lead').status === 'error');
  assert.deepEqual(
    digest.list().map((item) => item.text),
    ['The smoke test passed.'],
  );

  now = Date.parse('2026-12-11T14:00:00Z');
  await digest.deliverDue();
  assert.match(sent.at(-1), /The smoke test passed\./);
  assert.deepEqual(digest.list(), []);
});

test('lead direct chat counts its own reply when limiting messages from other sessions', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  const { runner } = await runnerFor(t, store);
  const prompts = [];
  let releaseFirst = () => {};
  let markStarted = () => {};
  const firstStarted = new Promise((resolve) => {
    markStarted = () => resolve(undefined);
  });
  runner.execute = async (command, _agent, _message, prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      markStarted();
      await new Promise((resolve) => {
        releaseFirst = () => resolve(undefined);
      });
      return leadOutput(command.format, 'Direct response after room reports');
    }
    return leadOutput(command.format, 'Next direct response');
  };

  store.addMessage('turn-before-room-reports', 'user', 'Start a slow turn', 'dm-lead');
  runner.kick();
  await firstStarted;
  for (let index = 0; index < 21; index += 1)
    store.addMessage(`room-report-${index}`, 'lead', `Room report ${String(index).padStart(2, '0')}`, 'dm-lead');
  releaseFirst();
  await until(() => !runner.active.size && store.agent('lead').status === 'idle');

  await turn(runner, store, 'turn-after-room-reports', 'What did the room sessions report?');

  assert.ok(prompts[1].includes('Room report 01'));
  assert.ok(prompts[1].includes('Room report 20'));
  assert.doesNotMatch(prompts[1], /Room report 00/);
  assert.ok(prompts[1].includes('Some earlier messages may be omitted.'));
  assert.doesNotMatch(prompts[1], /Direct response after room reports/);
});
