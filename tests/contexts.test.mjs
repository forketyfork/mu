import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../src/server.mjs';
import { Store } from '../src/store.mjs';
import { explainerFor } from '../src/contexts.mjs';
import { MAX_CONTEXT_CHARS } from '../src/runner.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { until } from './wait.mjs';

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
  async send(from, text, conversationId, meta) {
    return this.options.onMessage(crypto.randomUUID(), from, text, conversationId, meta);
  }
}

// An agent CLI that records each run. An explanation (MU_EXPLAIN_MESSAGE_ID) answers with the session it resumed; a
// chat turn answers "done". Files in its directory steer it: `hold` keeps a chat turn running until it is removed,
// `fail` makes every run exit 3, `slow` keeps an explanation running, `long` makes the explanation longer than a context,
// `late` keeps an explanation running until SIGTERM and then prints a reply and exits 0, `read` makes it read the
// history that its prompt names with the Mu CLI and answer with the line that mentions a pelican, `tasks` makes it run
// the task list command of its prompt and answer with the titles, and `ack` makes it try to acknowledge the message
// whose ID the file holds and answer with what Mu said.
// A chat turn whose prompt says SAY-DM first posts in its agent's private chat with the Mu CLI.
async function fixtureAdapter(directory) {
  const script = join(directory, 'adapter.mjs');
  const runs = join(directory, 'runs.jsonl');
  const file = (name) => JSON.stringify(join(directory, name));
  await writeFile(
    script,
    `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const cli = (...args) => execFileSync(process.execPath, [${JSON.stringify(join(ROOT, 'src/cli.mjs'))}, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const explain = process.env.MU_EXPLAIN_MESSAGE_ID ?? null;
appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ agent: process.env.MU_AGENT_ID, explain: explain && Number(explain), message: Number(process.env.MU_MESSAGE_ID), conversation: process.env.MU_CONVERSATION_ID, session: process.argv[2] || null, prompt }) + '\\n');
if (existsSync(${file('fail')})) process.exit(3);
if (explain) {
  if (existsSync(${file('late')})) {
    process.on('SIGTERM', () => { console.log('A reply after the deadline.'); process.exit(0); });
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (existsSync(${file('read')})) {
    const [, conversation, before] = /history --conversation (\\S+) --before (\\d+) --limit 50/.exec(prompt);
    const output = cli('history', '--conversation', conversation, '--before', before, '--limit', '50');
    const found = JSON.parse(output).messages.find((message) => message.text.includes('pelican'));
    console.log(found ? 'Earlier, #' + found.id + ' said: ' + found.text : 'Nothing about a pelican.');
    process.exit(0);
  }
  if (existsSync(${file('tasks')})) {
    const [, options] = /task list ((?:--[a-z-]+(?: [a-z0-9][a-z0-9-]*)? ?)+)/.exec(prompt);
    console.log('Tasks: ' + JSON.parse(cli('task', 'list', ...options.trim().split(' '))).map((task) => task.title).join(', ') + '.');
    process.exit(0);
  }
  if (existsSync(${file('ack')})) {
    try {
      cli('ack', '--message', readFileSync(${file('ack')}, 'utf8'));
      console.log('Acknowledged.');
    } catch (error) {
      console.log('Refused: ' + error.stderr.trim());
    }
    process.exit(0);
  }
  while (existsSync(${file('slow')})) await new Promise((r) => setTimeout(r, 10));
  console.log(existsSync(${file('long')}) ? 'x'.repeat(${MAX_CONTEXT_CHARS + 500}) : 'It is about #' + explain + ', from session ' + (process.argv[2] || 'none') + '.');
} else {
  if (prompt.includes('SAY-DM')) {
    const { main } = await import(${JSON.stringify(join(ROOT, 'src/cli.mjs'))});
    await main(['say', '--conversation', 'dm-' + process.env.MU_AGENT_ID, 'The report is in the room.']);
  }
  while (existsSync(${file('hold')})) await new Promise((r) => setTimeout(r, 10));
  console.log('NO_REPLY');
}
`,
  );
  return {
    custom: { fixture: { command: process.execPath, args: [script, '{session}'] } },
    runs: async () =>
      existsSync(runs)
        ? (await readFile(runs, 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
    set: (name, content = '') => writeFile(join(directory, name), content),
    clear: (name) => rm(join(directory, name), { force: true }),
  };
}

const agent = (id, adapter = 'fixture') => ({
  id,
  role: id === 'lead' ? 'lead' : 'worker',
  adapter,
  cwd: ROOT,
  task: '',
});

async function startApp(t) {
  const port = await freePort();
  const directory = await shortTempDir(t, 'contexts');
  const adapter = await fixtureAdapter(directory);
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: join(directory, 'data'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    custom: adapter.custom,
  });
  await app.start();
  t.after(() => app.close());
  const call = async (method, path, data, headers = userHeaders(app)) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const post = (path, data = {}) => call('POST', path, data);
  for (const id of ['lead', 'worker']) assert.equal((await post('/api/agents', agent(id))).status, 201);
  assert.equal((await post('/api/agents', agent('helper', 'manual'))).status, 201);
  const room = await post('/api/conversations', {
    kind: 'room',
    id: 'room-a',
    name: 'Room A',
    members: ['lead', 'worker', 'helper'],
  });
  assert.equal(room.status, 201, JSON.stringify(room.body));
  // Messages that mention nobody start no chat turn.
  let transport = 0;
  const say = (from, text, conversationId = 'room-a', meta = {}) =>
    app.store.addMessage(`test-${(transport += 1)}`, from, text, conversationId, meta);
  const ready = (id) =>
    until(() => ['ready', 'failed'].includes(app.store.messageContext(id)?.status), `the context of #${id}`);
  return { app, call, post, say, ready, adapter };
}

test('an agent explains its own message in the session that wrote it, and the context is kept with the message', async (t) => {
  const { app, call, post, say, ready, adapter } = await startApp(t);
  app.store.updateAgent('worker', { sessionIds: { 'room-a': 'worker-room', 'dm-worker': 'worker-dm' } });
  const message = say('worker', 'The migration is merged; the old table goes next week.');
  const before = app.store.messages(1000).length;

  const asked = await post(`/api/messages/${message.id}/context`);
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  assert.deepEqual([asked.body.messageId, asked.body.status, asked.body.agentId], [message.id, 'pending', 'worker']);
  await ready(message.id);
  const context = app.store.messageContext(message.id);
  assert.equal(context.status, 'ready', context.error);
  assert.equal(context.text, `It is about #${message.id}, from session worker-room.`);

  const [run] = await adapter.runs();
  assert.deepEqual(
    [run.agent, run.explain, run.message, run.conversation, run.session],
    ['worker', message.id, message.id, 'room-a', 'worker-room'],
  );
  assert.match(run.prompt, /The migration is merged; the old table goes next week\./);
  assert.match(run.prompt, /it is not posted to the chat/);
  assert.match(run.prompt, /at most two short paragraphs/);
  assert.equal(app.store.messages(1000).length, before, 'the explanation is no chat message');
  assert.deepEqual(
    [app.store.agent('worker').status, app.store.agent('worker').pending],
    ['idle', 0],
    'the explanation leaves the status and the inbox as they were',
  );

  // Agents read the context with the message: one message, a history page and an inbox.
  const lead = app.identity.issue('lead');
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${lead}` };
  const expected = { text: context.text, agentId: 'worker', createdAt: context.completedAt };
  assert.deepEqual((await call('GET', `/api/messages/${message.id}`, undefined, headers)).body.fullContext, expected);
  const history = await call('GET', '/api/conversations/room-a/messages', undefined, headers);
  assert.deepEqual(history.body.messages.find((item) => item.id === message.id).fullContext, expected);
  const mention = say('worker', '@helper see the plan', 'room-a');
  app.store.requestContext(mention.id, 'worker');
  app.store.updateContext(mention.id, 'worker', { status: 'ready', text: 'Plan.', completedAt: 'now' });
  assert.equal(app.store.inbox('helper').find((item) => item.id === mention.id).fullContext.text, 'Plan.');
  assert.equal(app.store.message(message.id).fullContext.text, context.text);

  // A written context is shown again as it is.
  const again = await post(`/api/messages/${message.id}/context`);
  assert.deepEqual([again.status, again.body.text], [200, context.text]);
  assert.equal((await adapter.runs()).length, 1, 'a written context is never written again');
});

test('a message posted from a turn in another conversation is explained in the session of that turn', async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  // Text adapters report no session, so the test names the sessions the worker has.
  app.store.updateAgent('worker', { sessionIds: { 'room-a': 'worker-room', 'dm-worker': 'worker-dm' } });
  say('user', '@worker SAY-DM, then finish.');
  await until(() => app.store.messages(10, 'dm-worker').length === 1, 'the report in the private chat');
  const report = app.store.messages(10, 'dm-worker')[0];
  assert.deepEqual([report.from, report.turnConversationId], ['worker', 'room-a']);
  await until(() => !app.runner.active.size, 'the end of the chat turn');
  const direct = say('worker', 'Written in the private chat itself.', 'dm-worker');
  assert.equal(direct.turnConversationId, undefined, 'a message from its own conversation names no other');

  await post(`/api/messages/${report.id}/context`);
  await ready(report.id);
  const explanation = (await adapter.runs()).find((run) => run.explain === report.id);
  assert.deepEqual([explanation.session, explanation.conversation], ['worker-room', 'room-a']);
  assert.match(explanation.prompt, /You posted it from your turn in room-a/);
});

test('the lead explains system notices and the messages of agents that run no turns, and a private chat goes to its agent', () => {
  const store = new Store();
  for (const id of ['lead', 'worker', 'retired', 'failed']) store.createAgent(agent(id));
  store.createAgent(agent('helper', 'manual'));
  store.updateAgent('retired', { status: 'stopped' });
  store.updateAgent('failed', { status: 'error' });
  store.createConversation({
    id: 'room-a',
    kind: 'room',
    name: 'Room A',
    members: ['lead', 'worker', 'retired', 'failed', 'helper'],
  });
  const explainer = (from, conversationId = 'room-a') =>
    explainerFor(store, store.addMessage(crypto.randomUUID(), from, 'text', conversationId)).agentId;
  assert.equal(explainer('worker'), 'worker');
  assert.equal(explainer('lead'), 'lead');
  assert.equal(explainer('system'), 'lead');
  assert.equal(explainer('retired'), 'lead');
  assert.equal(explainer('failed'), 'lead');
  assert.equal(explainer('helper'), 'lead', 'Mu runs no turn of a manual agent');
  assert.equal(explainer('user'), 'lead');
  assert.equal(explainer('user', 'dm-worker'), 'worker');
  assert.equal(explainer('user', 'dm-retired'), 'lead');
  store.updateAgent('worker', { paused: { at: new Date().toISOString(), by: 'user' } });
  assert.equal(explainer('worker'), 'lead', 'a paused author would keep the user waiting until Continue');
  store.updateAgent('worker', { paused: null });

  store.updateAgent('lead', { status: 'stopped' });
  const none = explainerFor(store, store.addMessage('last', 'retired', 'text', 'room-a'));
  assert.deepEqual(none, { agentId: null, reasons: ['@retired is stopped', '@lead is stopped'] });
  store.close();
});

test('only the user asks for a context, and nobody is asked when no agent can explain the message', async (t) => {
  const { app, call, post, say } = await startApp(t);
  const message = say('helper', 'A manual note.');
  const worker = { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('worker')}` };
  const refused = await call('POST', `/api/messages/${message.id}/context`, {}, worker);
  assert.equal(refused.status, 403);
  assert.equal((await post('/api/messages/999999/context')).status, 404);
  app.store.updateAgent('lead', { status: 'stopped' });
  const nobody = await post(`/api/messages/${message.id}/context`);
  assert.equal(nobody.status, 409);
  assert.match(nobody.body.error, /@helper is a manual agent.*@lead is stopped/);
  assert.equal(app.store.messageContext(message.id), null);
});

test('a failed explanation is reported on the context, leaves its agent as it was, and is asked for again', async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  const message = say('worker', 'Done with the review.');
  await adapter.set('fail');
  await post(`/api/messages/${message.id}/context`);
  await ready(message.id);
  const failed = app.store.messageContext(message.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /exited 3/);
  assert.deepEqual([app.store.agent('worker').status, app.store.agent('worker').lastError], ['idle', null]);

  await adapter.clear('fail');
  const again = await post(`/api/messages/${message.id}/context`);
  assert.deepEqual([again.status, again.body.status, again.body.agentId], [202, 'pending', 'worker']);
  await ready(message.id);
  assert.equal(app.store.messageContext(message.id).status, 'ready');
});

test('an explanation waits for a chat turn in progress and runs before the queued messages; a long one is cut', async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  const message = say('worker', 'The flaky test is quarantined.');
  await adapter.set('hold');
  await adapter.set('long');
  say('user', '@worker first');
  await until(() => app.runner.active.get('worker')?.child, 'the chat turn');
  const asked = await post(`/api/messages/${message.id}/context`);
  assert.equal(asked.body.status, 'pending');
  say('user', '@worker second');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(app.store.messageContext(message.id).status, 'pending', 'one process per agent');
  await adapter.clear('hold');
  await ready(message.id);
  await until(() => !app.runner.active.size && !app.store.inbox('worker').length, 'the second chat turn');
  assert.deepEqual(
    (await adapter.runs()).map((run) => (run.explain ? 'explain' : 'chat')),
    ['chat', 'explain', 'chat'],
  );
  const { text } = app.store.messageContext(message.id);
  assert.equal(Array.from(text).length, MAX_CONTEXT_CHARS);
  assert.ok(text.endsWith('…'));
});

test('a context whose agent stops goes to the lead when asked again, and a slow explanation is ended', async (t) => {
  const { app, call, post, say, ready, adapter } = await startApp(t);
  app.store.updateAgent('lead', { sessionIds: { 'room-a': 'lead-room' } });
  const message = say('worker', 'The deploy is blocked on access.');
  await adapter.set('slow');
  await post(`/api/messages/${message.id}/context`);
  await until(() => app.store.messageContext(message.id).status === 'running', 'the explanation');
  assert.equal((await call('PATCH', '/api/agents/worker', { status: 'stopped' })).status, 200);
  await ready(message.id);
  assert.match(app.store.messageContext(message.id).error, /@worker was stopped before it finished/);

  const deadline = app.runner.explainTimeoutMs;
  app.runner.explainTimeoutMs = 200;
  const rerouted = await post(`/api/messages/${message.id}/context`);
  assert.deepEqual([rerouted.status, rerouted.body.agentId], [202, 'lead']);
  await ready(message.id);
  assert.match(app.store.messageContext(message.id).error, /@lead did not finish the explanation within 0\.2 seconds/);
  assert.equal(app.store.agent('lead').status, 'idle');

  // The request that succeeds has the usual deadline: starting the CLI alone can take 200 ms on a busy machine.
  app.runner.explainTimeoutMs = deadline;
  await adapter.clear('slow');
  await post(`/api/messages/${message.id}/context`);
  await ready(message.id);
  const context = app.store.messageContext(message.id);
  assert.deepEqual([context.status, context.agentId], ['ready', 'lead']);
  assert.equal(context.text, `It is about #${message.id}, from session lead-room.`);
  const last = (await adapter.runs()).at(-1);
  assert.match(last.prompt, /This is your session of that conversation/);
  assert.match(last.prompt, /Message #\d+ from @worker/);
});

test('a context that a stopped service was writing is asked for again at the next start', async (t) => {
  const filename = join(await shortTempDir(t, 'contexts-restart'), 'mu.sqlite');
  let store = new Store(filename);
  store.createAgent(agent('worker'));
  const message = store.addMessage('one', 'worker', 'Report');
  store.requestContext(message.id, 'worker');
  store.updateContext(message.id, 'worker', { status: 'running', startedAt: new Date().toISOString() });
  assert.throws(() => store.requestContext(store.addMessage('two', 'worker', 'More').id + 1, 'worker'), /Unknown/);
  store.close();
  store = new Store(filename);
  t.after(() => store.close());
  assert.deepEqual(
    store.openContexts().map((context) => [context.messageId, context.status, context.startedAt]),
    [[message.id, 'pending', null]],
  );
  assert.equal(store.agent('worker').status, 'idle', 'an explanation is not a chat turn to inspect');
  store.updateContext(message.id, 'worker', { status: 'ready', text: 'Done.', completedAt: 'now' });
  assert.throws(() => store.requestContext(message.id, 'lead'), /has its context/);
  assert.equal(store.updateContext(message.id, 'worker', { status: 'failed' }), null, 'a written context is final');
});

test('an explaining agent reads with the Mu CLI what the messages in its prompt leave out', async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  const plan = say('lead', 'The pelican plan: move the nightly import to the new queue.');
  for (let index = 1; index <= 15; index += 1) say('helper', `Note ${index}.`);
  const message = say('worker', 'Done, as planned.');
  await adapter.set('read');
  await post(`/api/messages/${message.id}/context`);
  await ready(message.id);
  const context = app.store.messageContext(message.id);
  assert.equal(context.status, 'ready', context.error);
  assert.equal(context.text, `Earlier, #${plan.id} said: ${plan.text}`);
  const { prompt } = (await adapter.runs()).find((run) => run.explain === message.id);
  assert.doesNotMatch(prompt, /pelican/, 'the plan is older than the messages in the prompt');
  assert.match(prompt, /Find out before you write/);
  assert.match(prompt, /room list/);
});

test('an explaining agent finds the done tasks of the conversation with the task list command of its prompt', async (t) => {
  const { app, call, post, say, ready, adapter } = await startApp(t);
  const created = await post('/api/tasks', { title: 'Move the import', conversationId: 'room-a', agentIds: [] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await call('PATCH', `/api/tasks/${created.body.id}`, { status: 'ready', result: 'Moved' });
  assert.equal((await post(`/api/tasks/${created.body.id}/verify`)).status, 200);
  await post('/api/tasks', { title: 'Watch the queue', conversationId: 'room-a', agentIds: [] });
  const message = say('worker', 'Both are on the board.');
  await adapter.set('tasks');
  await post(`/api/messages/${message.id}/context`);
  await ready(message.id);
  const context = app.store.messageContext(message.id);
  assert.equal(context.status, 'ready', context.error);
  assert.match(context.text, /^Tasks: .*Move the import/, 'a verified task is listed');
  assert.match(context.text, /Watch the queue/);
});

test('an explanation runs while the chat is down, and the chat turns wait for the chat', async (t) => {
  const { app, say, post, ready, adapter } = await startApp(t);
  app.runner.chat.state.connected = false;
  const queued = say('lead', '@worker Check the import.');
  const message = say('worker', 'The import is done.');
  assert.equal((await post(`/api/messages/${message.id}/context`)).status, 202);
  await ready(message.id);
  assert.equal(app.store.messageContext(message.id).status, 'ready', app.store.messageContext(message.id).error);
  assert.ok(!(await adapter.runs()).some((run) => !run.explain), 'no chat turn ran without the chat');
  app.runner.chat.state.connected = true;
  app.runner.kick();
  await until(async () => (await adapter.runs()).some((run) => !run.explain && run.message === queued.id), 'the turn');
});

test('an explanation cannot acknowledge the messages that wait for its next turn', async (t) => {
  const { app, say, post, ready, adapter } = await startApp(t);
  // A paused runner starts nothing, so that the explanation runs before the turn of the queued message.
  app.runner.holdTurns = true;
  const queued = say('lead', '@worker Check the import.');
  const message = say('worker', 'The import is done.');
  await adapter.set('ack', String(queued.id));
  await post(`/api/messages/${message.id}/context`);
  app.runner.holdTurns = false;
  app.runner.kick();
  await ready(message.id);
  const context = app.store.messageContext(message.id);
  assert.match(context.text, /^Refused: .*unavailable while running/, context.text);
  await until(async () => (await adapter.runs()).some((run) => !run.explain && run.message === queued.id), 'the turn');
});

test('a short history needs no reading back, and the prompt says who reads the context', async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  say('lead', 'Look at the import.');
  const message = say('worker', 'Done.');
  await post(`/api/messages/${message.id}/context`);
  await ready(message.id);
  const { prompt } = (await adapter.runs()).find((run) => run.explain === message.id);
  assert.doesNotMatch(prompt, /history --conversation/, 'the prompt holds every earlier message');
  assert.match(
    prompt,
    /every agent that reads message #\d+ gets it with the message: the members of room-a \(@lead, @worker, @helper\)/,
  );
  assert.match(prompt, /leave out what you know from conversations that they are not in/);
  assert.equal(app.store.messageContext(message.id).status, 'ready');
});

test('an explanation keeps no worker from retirement: the worker is stopped, and the context asks to be asked again', async (t) => {
  const { app, call, post, say, ready, adapter } = await startApp(t);
  const created = await post('/api/tasks', { title: 'Import', conversationId: 'room-a', agentIds: ['worker'] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const message = say('worker', 'The import is done.');
  await adapter.set('slow');
  await post(`/api/messages/${message.id}/context`);
  await until(() => app.store.messageContext(message.id).status === 'running', 'the explanation');
  assert.equal(app.runner.active.size, 0, 'an explanation is no chat turn');
  const done = await call('PATCH', `/api/tasks/${created.body.id}`, { status: 'ready', result: 'Imported' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const verified = await post(`/api/tasks/${created.body.id}/verify`);
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const task = app.tasks.find(created.body.id);
  assert.deepEqual([task.retiredAgentIds, task.retirementIssues], [['worker'], []]);
  assert.equal(app.store.agent('worker').status, 'stopped');
  await ready(message.id);
  assert.match(app.store.messageContext(message.id).error, /@worker was stopped before it finished/);
});

test('an explanation past its deadline fails even when its CLI then prints a reply and exits 0', async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  const message = say('worker', 'Merged.');
  await adapter.set('late');
  app.runner.explainTimeoutMs = 200;
  await post(`/api/messages/${message.id}/context`);
  await ready(message.id);
  const context = app.store.messageContext(message.id);
  assert.equal(context.status, 'failed');
  assert.match(context.error, /@worker did not finish the explanation within 0\.2 seconds/);
  assert.equal(context.text, null);
});

test("an assignment from the lead's turn in another conversation records that turn, as a message does", async (t) => {
  const { app, call, say, adapter } = await startApp(t);
  await adapter.set('hold');
  say('user', 'Start the import work, please.', 'dm-lead');
  await until(() => app.runner.active.get('lead')?.child, "the lead's turn");
  const lead = { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('lead')}` };
  const spawned = await call(
    'POST',
    '/api/agents',
    {
      id: 'importer',
      role: 'worker',
      adapter: 'manual',
      cwd: ROOT,
      task: 'Move the import.',
      taskTitle: 'Import',
      conversationId: 'room-a',
    },
    lead,
  );
  assert.equal(spawned.status, 201, JSON.stringify(spawned.body));
  const assignment = app.store.messages(10, 'room-a').at(-1);
  assert.deepEqual(
    [assignment.from, assignment.text, assignment.turnConversationId],
    ['lead', '@importer\n\nMove the import.', 'dm-lead'],
  );
  await adapter.clear('hold');
});

test("a queued message reaches its agent's turn with the full context written meanwhile", async (t) => {
  const { app, post, say, ready, adapter } = await startApp(t);
  await adapter.set('hold');
  say('user', '@worker first');
  await until(() => app.runner.active.get('worker')?.child, 'the chat turn');
  const queued = say('lead', '@worker take the import next');
  await post(`/api/messages/${queued.id}/context`);
  await ready(queued.id);
  assert.equal(app.store.messageContext(queued.id).agentId, 'lead');
  await adapter.clear('hold');
  await until(() => !app.runner.active.size && !app.store.inbox('worker').length, 'the second chat turn');
  const turn = (await adapter.runs()).filter((run) => run.agent === 'worker' && !run.explain).at(-1);
  assert.match(
    turn.prompt,
    new RegExp(
      `Incoming chat message #${queued.id} from @lead:\\n@worker take the import next\\nIts full context, which @lead wrote for the user:\\nIt is about #${queued.id}, from session none\\.`,
    ),
  );
});
