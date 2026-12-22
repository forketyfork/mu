import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Runner } from '../src/runner.mjs';
import { createApp, ROOT } from '../src/server.mjs';
import { createPause, readProcessIdentity, sweepPausedProcesses } from '../src/pause.mjs';
import { main } from '../src/cli.mjs';
import { testIdentity, userHeaders } from './identity-fixture.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { freePort, processInspectionSkip, removeAtExit, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { readLines } from './lines.mjs';
import { until } from './wait.mjs';

// A test that reads process state with ps.
const needsPs = { skip: processInspectionSkip };

const TICKS = 25;
// Every process that a test here may stop loads the guard, so that it does not stay stopped if the test run dies.
const GUARD = new URL('stand-in-guard.mjs', import.meta.url).href;
// A turn that writes a line every 40 ms, TICKS times, and then replies with its process ID. It records each run and
// each SIGTERM, which it answers by exiting, as a CLI does.
const ADAPTER = `import ${JSON.stringify(GUARD)};
import { appendFileSync } from 'node:fs';
for await (const _chunk of process.stdin);
const [ticks, runs, terms] = process.argv.slice(2);
appendFileSync(runs, process.pid + '\\n');
process.on('SIGTERM', () => { appendFileSync(terms, process.pid + '\\n'); process.exit(0); });
let count = 0;
const timer = setInterval(() => {
  appendFileSync(ticks, 'tick\\n');
  if (++count === ${TICKS}) { clearInterval(timer); console.log('done ' + process.pid); }
}, 40);
`;

const processState = (pid) => {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, { filename = null, now = undefined } = {}) {
  await mkdir(join(ROOT, '.tmp'), { recursive: true });
  const directory = removeAtExit(await mkdtemp(join(ROOT, '.tmp/pause-')));
  const script = join(directory, 'adapter.mjs');
  await writeFile(script, ADAPTER);
  const files = { ticks: join(directory, 'ticks'), runs: join(directory, 'runs'), terms: join(directory, 'terms') };
  const custom = { ticker: { command: process.execPath, args: [script, files.ticks, files.runs, files.terms] } };
  const home = await temporaryMuHome(t);
  const identity = testIdentity(t);
  const sent = [];
  const chat = {
    state: { connected: true },
    async send(from, text, conversationId) {
      sent.push({ from, text, conversationId });
    },
  };
  const open = (store) => {
    const runner = new Runner({ home, identity, store, chat, root: ROOT, url: 'http://127.0.0.1:4310', custom, now });
    return { runner, pause: createPause({ store, runner }) };
  };
  const store = new Store(filename ? join(directory, filename) : ':memory:');
  return { directory, files, sent, store, open, ...open(store) };
}

const closeRunner = async (runner, store) => {
  runner.close();
  await until(() => !runner.active.size && !runner.explaining.size, 'the runner to end its turns');
  store.close();
};

test(
  'Pause freezes a running turn at once, and Continue lets the same process finish the same turn',
  needsPs,
  async (t) => {
    const { files, sent, store, runner, pause } = await fixture(t);
    t.after(() => closeRunner(runner, store));
    store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
    const trigger = store.addMessage('task', 'user', '@worker Tick');
    runner.kick();
    await until(async () => (await readLines(files.ticks)).length >= 3, 'the turn to start ticking');
    const pid = runner.running('worker').child.pid;

    assert.deepEqual(pause.pause({ agents: ['worker'] }, 'user'), { paused: ['worker'] });
    assert.match(processState(pid), /T/);
    await until(() => store.agent('worker').paused?.process, 'the paused process to be recorded');
    assert.equal(store.agent('worker').paused.process.pid, pid);
    assert.equal(store.agent('worker').paused.process.pgid, pid);
    assert.equal(store.agent('worker').paused.by, 'user');
    const frozen = (await readLines(files.ticks)).length;
    await sleep(400);
    assert.equal((await readLines(files.ticks)).length, frozen, 'a paused turn does nothing');
    assert.ok(frozen < TICKS);

    assert.deepEqual(pause.resume({ agents: ['worker'] }, 'user'), { continued: ['worker'] });
    await until(() => !runner.active.size, 'the turn to finish');
    assert.equal(store.agent('worker').status, 'idle', store.agent('worker').lastError);
    assert.equal(store.agent('worker').paused, null);
    assert.deepEqual(await readLines(files.runs), [String(pid)], 'one process ran the whole turn');
    assert.deepEqual(sent, [{ from: 'worker', text: `@user\n\ndone ${pid}`, conversationId: 'common' }]);
    assert.equal(store.inbox('worker').length, 0);
    assert.equal(store.message(trigger.id).id, trigger.id);
  },
);

test('A paused agent starts no turn until Continue', async (t) => {
  const { files, sent, store, runner, pause } = await fixture(t);
  t.after(() => closeRunner(runner, store));
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
  pause.pause({ agents: ['worker'] }, 'user');
  store.addMessage('task', 'user', '@worker Tick');
  runner.kick();
  await sleep(300);
  assert.equal(runner.running('worker'), null);
  assert.deepEqual(await readLines(files.runs), []);
  pause.resume({ all: true }, 'user');
  await until(async () => (await readLines(files.runs)).length === 1, 'the queued turn to start after Continue');
  await until(() => !runner.active.size, 'the turn to finish');
  assert.equal(sent.length, 1);
});

// The user waits for an explanation with the popover open; a paused agent would leave it waiting until Continue.
test('An explanation asked of an agent that is paused before it starts fails, so that the user asks another', async (t) => {
  const { files, store, runner, pause } = await fixture(t);
  t.after(() => closeRunner(runner, store));
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
  const message = store.addMessage('task', 'worker', 'Ticked');
  store.requestContext(message.id, 'worker');
  pause.pause({ agents: ['worker'] }, 'user');
  runner.kick();
  const context = store.messageContext(message.id);
  assert.equal(context.status, 'failed');
  assert.match(context.error, /^@worker is paused, so it cannot explain the message\. Ask again/);
  assert.equal(runner.explaining.size, 0);
  assert.deepEqual(await readLines(files.runs), []);
});

test('An agent paused while its turn is being prepared stops as soon as its process exists', needsPs, async (t) => {
  const { files, store, runner, pause } = await fixture(t);
  t.after(() => closeRunner(runner, store));
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
  store.addMessage('task', 'user', '@worker Tick');
  runner.kick();
  // The turn exists, but its prompt is still being prepared, so there is no process to stop yet.
  assert.equal(runner.running('worker').child, null);
  pause.pause({ agents: ['worker'] }, 'user');
  await until(() => runner.running('worker')?.child?.pid, 'the turn to start its process');
  const pid = runner.running('worker').child.pid;
  await until(() => /T/.test(processState(pid)), 'the new process to be stopped');
  await sleep(300);
  assert.equal((await readLines(files.ticks)).length, 0);
  pause.resume({ agents: ['worker'] }, 'user');
  await until(() => !runner.active.size, 'the turn to finish');
  assert.equal((await readLines(files.ticks)).length, TICKS);
});

test('Stopping a paused agent ends its process by its own SIGTERM handler and clears the pause', needsPs, async (t) => {
  const { files, store, runner, pause } = await fixture(t);
  t.after(() => closeRunner(runner, store));
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
  store.addMessage('task', 'user', '@worker Tick');
  runner.kick();
  await until(async () => (await readLines(files.ticks)).length >= 1, 'the turn to start ticking');
  const pid = runner.running('worker').child.pid;
  pause.pause({ agents: ['worker'] }, 'user');
  assert.match(processState(pid), /T/);
  runner.stop('worker');
  // A stopped process keeps SIGTERM pending until it continues; without SIGCONT only SIGKILL would end it.
  await until(async () => (await readLines(files.terms)).length === 1, 'the SIGTERM handler to run');
  assert.deepEqual(await readLines(files.terms), [String(pid)]);
  await until(() => !runner.active.size, 'the turn to end');
  assert.equal(store.agent('worker').status, 'stopped');
  assert.equal(store.agent('worker').paused, null);
});

test(
  'A shutdown ends a paused turn by its handler, and the pause holds across a restart until Continue',
  needsPs,
  async (t) => {
    const first = await fixture(t, { filename: 'state.sqlite' });
    const { files, store, runner, pause } = first;
    store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
    const trigger = store.addMessage('task', 'user', '@worker Tick');
    runner.kick();
    await until(async () => (await readLines(files.ticks)).length >= 1, 'the turn to start ticking');
    pause.pause({ agents: ['worker'] }, 'user');
    await until(() => store.agent('worker').paused?.process, 'the paused process to be recorded');
    runner.close();
    await until(() => !runner.active.size, 'the shutdown to end the turn');
    assert.equal((await readLines(files.terms)).length, 1, 'the paused turn ended by its SIGTERM handler');
    assert.equal(store.agent('worker').interruptedMessageId, trigger.id);
    assert.equal(store.agent('worker').paused.process, undefined, 'a process that ended is no longer recorded');
    store.close();

    const reopened = new Store(join(first.directory, 'state.sqlite'));
    const second = first.open(reopened);
    t.after(() => closeRunner(second.runner, reopened));
    assert.equal(reopened.agent('worker').paused.by, 'user');
    second.runner.kick();
    await sleep(300);
    assert.equal(second.runner.running('worker'), null);
    assert.equal((await readLines(files.runs)).length, 1);
    second.pause.resume({ agents: ['worker'] }, 'user');
    await until(
      async () => (await readLines(files.runs)).length === 2,
      'the interrupted message to run after Continue',
    );
    await until(() => !second.runner.active.size, 'the turn to finish');
    assert.equal(reopened.inbox('worker').length, 0);
  },
);

test('A run counts only the time it is not paused against its deadline', async (t) => {
  // The runner's clock follows the mocked one below.
  const { directory, store, runner } = await fixture(t, { now: () => Date.now() });
  t.after(() => closeRunner(runner, store));
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'ticker', cwd: ROOT, task: 'Tick' });
  const agent = store.agent('worker');
  // The run replies once the test lets it, and the deadline moves only with the mocked clock, so neither depends on how
  // fast the process starts.
  const run = (name) => {
    const go = join(directory, name);
    const entry = { child: null, stopped: false, conversationId: 'common', explaining: 1 };
    const command = {
      command: process.execPath,
      args: [
        '--import',
        GUARD,
        '-e',
        `const fs = require('fs'); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(t); console.log('explained'); } }, 10);`,
      ],
      format: 'text',
    };
    runner.explaining.set('worker', entry);
    const done = runner.execute(command, agent, { id: 1, conversationId: 'common' }, 'prompt', entry, {
      timeoutMs: 1000,
    });
    return { done, release: () => writeFile(go, '') };
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  try {
    // 600 ms before the pause and 399 ms after it leave 1 ms of the deadline; the 5 seconds paused do not count.
    const kept = run('kept');
    t.mock.timers.tick(600);
    runner.pauseTurn('worker');
    t.mock.timers.tick(5000);
    runner.continueTurn('worker');
    t.mock.timers.tick(399);
    await kept.release();
    assert.deepEqual(await kept.done, { stdout: 'explained\n' });

    // The time before and after a pause adds up.
    const late = run('late');
    t.mock.timers.tick(600);
    runner.pauseTurn('worker');
    t.mock.timers.tick(5000);
    runner.continueTurn('worker');
    t.mock.timers.tick(400);
    await assert.rejects(late.done, { timedOut: true });
  } finally {
    t.mock.timers.reset();
    runner.explaining.delete('worker');
  }
});

test(
  'The start ends a process a crash left paused, and leaves one that only reuses its ID alone',
  needsPs,
  async (t) => {
    const directory = await shortTempDir(t, 'sweep');
    const marker = join(directory, 'terminated');
    // The process reports that its SIGTERM handler is in place, since a stop before that would let SIGTERM kill it.
    const orphan = async (name) => {
      const ready = join(directory, name);
      const child = spawn(
        process.execPath,
        [
          '--import',
          GUARD,
          '-e',
          `const fs = require('fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'term'); process.exit(0); }); fs.writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`,
        ],
        { detached: true, stdio: 'ignore' },
      );
      t.after(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // It has ended already.
        }
      });
      await until(() => existsSync(ready), 'the process to start');
      return child;
    };
    const store = new Store();
    t.after(() => store.close());

    const crashed = await orphan('crashed');
    process.kill(-crashed.pid, 'SIGSTOP');
    store.createAgent({ id: 'paused-one', role: 'worker', adapter: 'claude', cwd: ROOT, task: '' });
    store.updateAgent('paused-one', {
      paused: { at: new Date().toISOString(), by: 'user', process: await readProcessIdentity(crashed.pid) },
    });

    const other = await orphan('other');
    const identity = await readProcessIdentity(other.pid);
    store.createAgent({ id: 'reused', role: 'worker', adapter: 'claude', cwd: ROOT, task: '' });
    store.updateAgent('reused', {
      paused: {
        at: new Date().toISOString(),
        by: 'user',
        process: { ...identity, started: 'Mon Jan  1 00:00:00 2001' },
      },
    });

    const logged = [];
    await sweepPausedProcesses({ store, log: (line) => logged.push(line) });
    assert.equal(await readFile(marker, 'utf8'), 'term', 'the stopped orphan ended by its own handler');
    await until(async () => (await readProcessIdentity(crashed.pid)) === null, 'the orphan to be gone');
    assert.equal(processState(other.pid).includes('T'), false);
    assert.notEqual(await readProcessIdentity(other.pid), null, 'a process that only reuses the ID is not signalled');
    assert.equal(logged.length, 1);
    assert.match(logged[0], /@paused-one/);
    for (const id of ['paused-one', 'reused']) {
      assert.equal(store.agent(id).paused.process, undefined);
      assert.equal(store.agent(id).paused.by, 'user', 'the pause itself holds');
    }
  },
);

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

async function startApp(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'pause'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
  });
  await app.start();
  t.after(() => app.close());
  // Agents of a real adapter that never get a message, so no turn runs.
  /** @type {[string, string, Record<string, unknown>][]} */
  const agents = [
    ['lead', 'lead', {}],
    ['alpha', 'worker', {}],
    ['beta', 'worker', {}],
    ['retired', 'worker', {}],
    ['pr-reader', 'worker', { analysis: true }],
    ['human', 'worker', { adapter: 'manual' }],
  ];
  for (const [id, role, extra] of agents)
    app.store.createAgent({ id, role, adapter: 'claude', cwd: ROOT, task: '', ...extra });
  app.store.updateAgent('retired', { status: 'stopped' });
  const call = async (path, data, headers = userHeaders(app)) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });
    return { status: response.status, body: await response.json() };
  };
  const as = (agentId) => {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue(agentId)}` };
  };
  return { app, port, call, as };
}

test('The user pauses every managed agent that runs, and continues every paused one', async (t) => {
  const { app, call } = await startApp(t);
  const paused = await call('/api/pause', { all: true });
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.body.paused.sort(), ['alpha', 'beta', 'lead', 'pr-reader']);
  for (const id of ['retired', 'human']) assert.equal(app.store.agent(id).paused ?? null, null);
  const continued = await call('/api/continue', { all: true });
  assert.deepEqual(continued.body.continued.sort(), ['alpha', 'beta', 'lead', 'pr-reader']);
  for (const agent of app.store.agents()) assert.equal(agent.paused ?? null, null);
  assert.equal((await call('/api/pause', { agents: ['retired'] })).status, 409);
  assert.equal((await call('/api/pause', { agents: ['human'] })).status, 409);
  assert.equal((await call('/api/pause', { agents: ['nobody'] })).status, 404);
  assert.equal((await call('/api/pause', {})).status, 400);
  assert.equal((await call('/api/pause', { all: true, agents: ['alpha'] })).status, 400);
});

test('The lead pauses and continues workers, never itself, and a worker pauses nobody', async (t) => {
  const { app, call, as } = await startApp(t);
  const lead = as('lead');
  const all = await call('/api/pause', { all: true }, lead);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.paused.sort(), ['alpha', 'beta']);
  assert.equal(app.store.agent('lead').paused ?? null, null);
  assert.equal(app.store.agent('alpha').paused.by, 'lead');
  assert.equal((await call('/api/pause', { agents: ['lead'] }, lead)).status, 403);
  assert.equal((await call('/api/pause', { agents: ['pr-reader'] }, lead)).status, 403);
  assert.equal((await call('/api/continue', { agents: ['beta'] }, as('alpha'))).status, 403);
  assert.deepEqual((await call('/api/continue', { agents: ['beta'] }, lead)).body, { continued: ['beta'] });
  // A pause the user set is the user's to lift, on the lead and on a worker alike.
  await call('/api/pause', { agents: ['lead', 'beta'] });
  assert.equal((await call('/api/continue', { agents: ['lead'] }, lead)).status, 403);
  const userPaused = await call('/api/continue', { agents: ['beta'] }, lead);
  assert.equal(userPaused.status, 403);
  assert.match(userPaused.body.error, /The user paused @beta; only the user continues it/);
  assert.deepEqual((await call('/api/continue', { all: true }, lead)).body, { continued: ['alpha'] });
  assert.ok(app.store.agent('lead').paused);
  assert.equal(app.store.agent('beta').paused.by, 'user');
  assert.deepEqual((await call('/api/continue', { all: true })).body.continued.sort(), ['beta', 'lead']);
});

test('The CLI pauses and continues named agents or all of them', async (t) => {
  const { app, port } = await startApp(t);
  const env = { MU_URL: `http://127.0.0.1:${port}`, MU_DATA_DIR: app.identity.dataDir };
  assert.deepEqual(await main(['pause', '--id', 'alpha,beta'], env), { paused: ['alpha', 'beta'] });
  assert.ok(app.store.agent('beta').paused);
  // The roster shows who paused and when, but not the process record the start-up sweep needs.
  const [listed] = await main(['agents', '--id', 'beta'], env);
  assert.deepEqual(Object.keys(listed.paused).sort(), ['at', 'by']);
  assert.equal(listed.paused.by, 'user');
  assert.deepEqual(await main(['continue', '--all'], env), { continued: ['alpha', 'beta'] });
  assert.equal((await main(['agents', '--id', 'beta'], env))[0].paused, null);
  await assert.rejects(main(['pause'], env), /--id ID,ID or --all/);
  await assert.rejects(main(['pause', '--all', '--id', 'alpha'], env), /--id ID,ID or --all/);
});

test('A user message to a paused agent gets a notice that it waits for Continue', async (t) => {
  const { app, call } = await startApp(t);
  await call('/api/pause', { agents: ['alpha'] });
  const posted = await call('/api/messages', { conversationId: 'dm-alpha', text: 'Hello' });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  await until(
    () => app.store.messages(300, 'dm-alpha').some((message) => message.from === 'system'),
    'the delivery notice',
  );
  const notice = app.store.messages(300, 'dm-alpha').find((message) => message.from === 'system');
  assert.match(notice.text, /alpha is paused and takes it after Continue/);
});
