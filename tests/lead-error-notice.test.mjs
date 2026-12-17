import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runner } from '../src/runner.mjs';
import { ROOT } from '../src/server.mjs';
import { testIdentity } from './identity-fixture.mjs';
import { removeAtExit, temporaryMuHome } from './isolation.mjs';
import { until } from './wait.mjs';

// A fixture CLI that always fails, as a CLI does when its model gateway is down.
async function failingAdapter() {
  await mkdir(join(ROOT, '.tmp'), { recursive: true });
  const directory = await mkdtemp(join(ROOT, '.tmp/lead-error-notice-'));
  removeAtExit(directory);
  const script = join(directory, 'adapter.mjs');
  await writeFile(
    script,
    "for await (const chunk of process.stdin) {}\nconsole.error('API Error: 502 local proxy: upstream request failed @lead');\nprocess.exit(1);\n",
  );
  return { fixture: { command: process.execPath, args: [script] } };
}

async function failedTurn(t, { agent, room }) {
  const custom = await failingAdapter();
  const store = new Store();
  t.after(() => store.close());
  store.createAgent({
    id: 'lead',
    role: 'lead',
    adapter: agent === 'lead' ? 'fixture' : 'manual',
    cwd: ROOT,
    task: '',
  });
  store.createAgent({
    id: 'worker',
    role: 'worker',
    adapter: agent === 'worker' ? 'fixture' : 'manual',
    cwd: ROOT,
    task: '',
  });
  store.ensureDirect('lead');
  store.createConversation({
    id: 'task-room',
    kind: 'room',
    name: 'task-room',
    members: ['lead', 'worker'],
    createdBy: 'lead',
  });
  const sent = [];
  const chat = {
    state: { connected: true },
    async send(from, text, conversationId, meta) {
      sent.push({ from, text, conversationId });
      return store.addMessage(`notice-${sent.length}`, from, text, conversationId, meta);
    },
  };
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity: testIdentity(t),
    store,
    chat,
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    custom,
  });
  t.after(async () => {
    runner.close();
    await until(() => !runner.active.size);
  });
  const trigger = store.addMessage(
    'trigger',
    room === 'dm-lead' ? 'user' : agent === 'lead' ? 'worker' : 'lead',
    `@${agent} go`,
    room,
  );
  runner.kick();
  await until(() => store.agent(agent).status === 'error' && !runner.active.size);
  return { store, sent, trigger };
}

test('a lead that fails in a task room tells the user in the lead chat, which the user reads', async (t) => {
  const { store, sent, trigger } = await failedTurn(t, { agent: 'lead', room: 'task-room' });
  assert.equal(store.agent('lead').status, 'error');
  assert.deepEqual(
    sent.map(({ conversationId }) => conversationId),
    ['task-room', 'dm-lead'],
  );
  const [roomNotice, directNotice] = sent;
  assert.match(
    roomNotice.text,
    new RegExp(`^@user @worker Mu runtime: agent lead could not complete message #${trigger.id}: `),
  );
  assert.equal(directNotice.from, 'system');
  assert.match(
    directNotice.text,
    /^@user Mu runtime: the lead stopped with an error and runs no turns until it is resumed/,
  );
  assert.ok(directNotice.text.includes(`message #${trigger.id} in task-room`), directNotice.text);
  assert.ok(
    directNotice.text.includes('API Error: 502 local proxy: upstream request failed ＠lead'),
    directNotice.text,
  );
  assert.ok(directNotice.text.includes('node src/cli.mjs status --id lead --status idle'), directNotice.text);
  assert.ok(!directNotice.text.includes('@lead'), 'the notice must not mention the agent that cannot run');
});

test('a lead that fails in its own chat gets one notice there', async (t) => {
  const { sent } = await failedTurn(t, { agent: 'lead', room: 'dm-lead' });
  assert.deepEqual(
    sent.map(({ conversationId }) => conversationId),
    ['dm-lead'],
  );
  assert.match(sent[0].text, /^@user Mu runtime: agent lead could not complete message #\d+: /);
});

test('a worker that fails does not add a notice to the lead chat', async (t) => {
  const { sent } = await failedTurn(t, { agent: 'worker', room: 'task-room' });
  assert.deepEqual(
    sent.map(({ conversationId }) => conversationId),
    ['task-room'],
  );
});

test('a failed notice in the lead chat is recorded on the agent when the chat cannot post it', async (t) => {
  const custom = await failingAdapter();
  const store = new Store();
  t.after(() => store.close());
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'fixture', cwd: ROOT, task: '' });
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  store.ensureDirect('lead');
  store.createConversation({
    id: 'task-room',
    kind: 'room',
    name: 'task-room',
    members: ['lead', 'worker'],
    createdBy: 'lead',
  });
  const chat = {
    state: { connected: true },
    async send(from, text, conversationId, meta) {
      if (conversationId === 'dm-lead') throw new Error('IRC confirmation failed');
      return store.addMessage(`notice-${Math.random()}`, from, text, conversationId, meta);
    },
  };
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity: testIdentity(t),
    store,
    chat,
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    custom,
  });
  t.after(async () => {
    runner.close();
    await until(() => !runner.active.size);
  });
  store.addMessage('trigger', 'worker', '@lead go', 'task-room');
  runner.kick();
  await until(
    () =>
      !runner.active.size && /Could not post the failure notice in dm-lead/.test(store.agent('lead').lastError ?? ''),
  );
  assert.equal(store.agent('lead').status, 'error');
});
