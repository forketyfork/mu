import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Runner } from '../src/runner.mjs';
import { Store } from '../src/store.mjs';
import { createPause } from '../src/pause.mjs';
import { ROOT } from '../src/server.mjs';
import { testIdentity } from './identity-fixture.mjs';
import { shortTempDir, temporaryMuHome } from './isolation.mjs';
import { until } from './wait.mjs';

const line = (event) => `${JSON.stringify(event)}\n`;
// The failure events below are what each CLI printed against a local server that answered 502 "local proxy: upstream
// request failed". Claude Code reports the failure as a synthetic assistant message before the error result, pi starts
// an assistant message that holds only the error, and pi exits 0 where the others exit 1.
const claudeApiError =
  'API Error: 502 local proxy: upstream request failed. This is a server-side issue, usually temporary — try again in a moment.';
const codexApiError =
  'unexpected status 502 Bad Gateway: local proxy: upstream request failed, url: http://127.0.0.1:19516/v1/responses';
const piApiError = '502 local proxy: upstream request failed';

const adapters = [
  {
    format: 'claude',
    start: line({ type: 'system', subtype: 'init', session_id: 'claude-session', model: 'claude-opus-5-5' }),
    failureCode: 1,
    failure: `${line({
      type: 'assistant',
      error: 'server_error',
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: claudeApiError }] },
    })}${line({ type: 'result', subtype: 'success', session_id: 'claude-session', is_error: true, result: claudeApiError })}`,
    tool: line({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'true' } }],
      },
    }),
    streamedTool: line({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} },
      },
    }),
    reasoning: line({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'The request started.' }] },
    }),
    output: line({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Started an answer.' }] },
    }),
    success: line({ type: 'result', session_id: 'claude-session-2', is_error: false, result: 'Recovered.' }),
  },
  {
    format: 'codex',
    start: '',
    failureCode: 1,
    // A warning that the CLI prints as an item before the turn starts, as for a model that it has no metadata for.
    warning: line({
      type: 'item.completed',
      item: {
        id: 'item_0',
        type: 'error',
        message: 'Model metadata for `gpt-5` not found. Defaulting to fallback metadata.',
      },
    }),
    failure: `${line({ type: 'turn.started' })}${line({ type: 'error', message: codexApiError })}${line({
      type: 'turn.failed',
      error: { message: codexApiError },
    })}`,
    tool: line({ type: 'item.started', item: { type: 'command_execution', id: 'item-1', command: 'true' } }),
    reasoning: line({ type: 'item.completed', item: { type: 'reasoning', summary_text: ['The request started.'] } }),
    output: line({
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Started an answer.' },
    }),
    success: `${line({ type: 'thread.started', thread_id: 'codex-session-2' })}${line({
      type: 'item.completed',
      item: { type: 'agent_message', text: 'Recovered.' },
    })}`,
  },
  {
    format: 'pi',
    start: line({ type: 'session', id: 'pi-session' }),
    failureCode: 0,
    failure: ['message_start', 'message_end', 'turn_end'].reduce(
      (events, type) =>
        events +
        line({ type, message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: piApiError } }),
      '',
    ),
    tool: line({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tool-1', name: 'bash', arguments: { command: 'true' } }],
        stopReason: 'toolUse',
      },
    }),
    reasoning: line({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', delta: 'The request started.' },
    }),
    output: line({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Started an answer.' }], stopReason: 'stop' },
    }),
    success: `${line({ type: 'session', id: 'pi-session-2' })}${line({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered.' }], stopReason: 'stop' },
    })}`,
  },
];

const fakeCli = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
for await (const _chunk of process.stdin) {}
const [runsFile, outcomesFile] = process.argv.slice(2);
const attempt = existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\\n').filter(Boolean).length : 0;
appendFileSync(runsFile, 'run\\n');
const outcome = JSON.parse(readFileSync(outcomesFile, 'utf8'))[attempt];
if (!outcome) throw new Error('No fake CLI outcome for attempt ' + (attempt + 1));
process.stdout.write(outcome.stdout);
process.exitCode = outcome.code;
`;

/**
 * @param {import('node:test').TestContext} t
 * @param {any} adapter
 * @param {any[]} outcomes
 * @param {{ delays?: number[], quickRetries?: number, role?: string }} [options]
 */
async function fixture(t, adapter, outcomes, { delays = [0, 0, 0], quickRetries, role = 'worker' } = {}) {
  const directory = await shortTempDir(t, 'gateway-retry');
  const runsFile = join(directory, 'runs.txt');
  const outcomesFile = join(directory, 'outcomes.json');
  const script = join(directory, 'fake-cli.mjs');
  await writeFile(script, fakeCli);
  await writeFile(outcomesFile, JSON.stringify(outcomes));

  const store = new Store();
  const sent = [];
  const logs = [];
  const commands = [];
  const chat = {
    state: { connected: true },
    async send(from, text, conversationId) {
      sent.push({ from, text, conversationId });
    },
  };
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity: testIdentity(t),
    store,
    chat,
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    dataDir: directory,
    sockets: adapter.format === 'pi' ? { ensure: async () => join(directory, 'worker.sock') } : null,
    gatewayRetryDelaysMs: delays,
    ...(quickRetries !== undefined && { gatewayQuickRetries: quickRetries }),
    log: (message) => logs.push(message),
  });
  runner.command = (agent) => {
    commands.push(agent.sessionId);
    return {
      command: process.execPath,
      args: [script, runsFile, outcomesFile],
      format: adapter.format,
      env: { MU_URL: 'http://127.0.0.1:4310', MU_TOKEN_FILE: join(directory, 'credential') },
    };
  };
  store.createAgent({ id: 'worker', role, adapter: adapter.format, cwd: ROOT, task: 'Handle the request' });
  const message = store.addMessage('common', 'user', '@worker Handle the request');
  const pause = createPause({ store, runner });
  t.after(async () => {
    runner.close();
    await until(() => !runner.active.size && !runner.explaining.size, 'the runner to finish');
    store.close();
  });
  return {
    store,
    sent,
    logs,
    commands,
    runner,
    pause,
    message,
    runs: async () => (await readFile(runsFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean),
    start: () => runner.kick(),
    complete: () => until(() => !runner.active.size, 'the turn to finish'),
    output: adapter,
  };
}

const failed = (adapter, { prefix = '', after = '' } = {}) => ({
  stdout: `${adapter.start}${prefix}${adapter.failure}${after}`,
  code: adapter.failureCode,
});

for (const adapter of adapters) {
  test(`${adapter.format} retries a gateway 5xx when its stream has no assistant output or tool call`, async (t) => {
    const { store, logs, commands, runner, runs, start, complete, output } = await fixture(t, adapter, [
      failed(adapter),
      { stdout: `${adapter.start}${adapter.success}`, code: 0 },
    ]);
    start();
    await complete();
    assert.deepEqual(
      await runs(),
      ['run', 'run'],
      JSON.stringify({ agent: store.agent('worker'), logs, commands, sockets: Boolean(runner.sockets) }),
    );
    assert.equal(store.agent('worker').status, 'idle', store.agent('worker').lastError);
    assert.equal(store.inbox('worker').length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /retrying the turn after a local model gateway 5xx \(1\/3\) in 0 ms/);
    assert.deepEqual(commands, [null], 'the retry uses the same CLI invocation and session input');
    assert.equal(output.format, adapter.format);
    assert.equal(runner.active.size, 0);
  });

  test(`${adapter.format} does not retry a gateway 5xx after a tool call`, async (t) => {
    const { store, logs, runs, start, complete } = await fixture(t, adapter, [
      failed(adapter, { prefix: adapter.tool }),
    ]);
    start();
    await complete();
    assert.deepEqual(await runs(), ['run'], JSON.stringify({ agent: store.agent('worker'), logs }));
    assert.equal(logs.length, 0);
    assert.equal(store.agent('worker').status, 'error');
    assert.equal(store.inbox('worker').length, 1);
  });

  if (adapter.format === 'claude') {
    test('claude does not retry a gateway 5xx after a streamed tool call starts', async (t) => {
      const { store, logs, runs, start, complete } = await fixture(t, adapter, [
        failed(adapter, { prefix: adapter.streamedTool }),
      ]);
      start();
      await complete();
      assert.deepEqual(await runs(), ['run']);
      assert.equal(logs.length, 0);
      assert.equal(store.agent('worker').status, 'error');
      assert.equal(store.inbox('worker').length, 1);
    });
  }

  test(`${adapter.format} does not retry a gateway 5xx after assistant reasoning`, async (t) => {
    const { store, logs, runs, start, complete } = await fixture(t, adapter, [
      failed(adapter, { prefix: adapter.reasoning }),
    ]);
    start();
    await complete();
    assert.deepEqual(await runs(), ['run']);
    assert.equal(logs.length, 0);
    assert.equal(store.agent('worker').status, 'error');
    assert.equal(store.inbox('worker').length, 1);
  });

  test(`${adapter.format} does not retry a gateway 5xx after assistant text`, async (t) => {
    const { store, logs, runs, start, complete } = await fixture(t, adapter, [
      failed(adapter, { prefix: adapter.output }),
    ]);
    start();
    await complete();
    assert.deepEqual(await runs(), ['run'], JSON.stringify({ agent: store.agent('worker'), logs }));
    assert.equal(logs.length, 0);
    assert.equal(store.agent('worker').status, 'error');
    assert.equal(store.inbox('worker').length, 1);
  });

  test(`${adapter.format} does not retry an unrelated 502 error`, async (t) => {
    const unrelated = adapter.failure.replaceAll('local proxy: upstream request failed', 'another upstream failed');
    const { store, logs, runs, start, complete } = await fixture(t, adapter, [
      { stdout: `${adapter.start}${unrelated}`, code: adapter.failureCode },
    ]);
    start();
    await complete();
    assert.deepEqual(await runs(), ['run']);
    assert.equal(logs.length, 0);
    assert.equal(store.agent('worker').status, 'error');
    assert.equal(store.inbox('worker').length, 1);
  });

  test(`${adapter.format} does not retry the gateway message without a 5xx status`, async (t) => {
    const unauthorized = adapter.failure.replaceAll('502', '401');
    const { store, logs, runs, start, complete } = await fixture(t, adapter, [
      { stdout: `${adapter.start}${unauthorized}`, code: adapter.failureCode },
    ]);
    start();
    await complete();
    assert.deepEqual(await runs(), ['run']);
    assert.equal(logs.length, 0);
    assert.equal(store.agent('worker').status, 'error');
    assert.equal(store.inbox('worker').length, 1);
  });

  test(`${adapter.format} keeps the message pending and reports three retries when the gateway stays down`, async (t) => {
    const { store, logs, sent, runs, start, complete } = await fixture(t, adapter, [
      failed(adapter),
      failed(adapter),
      failed(adapter),
      failed(adapter),
    ]);
    start();
    await complete();
    assert.deepEqual(
      await runs(),
      ['run', 'run', 'run', 'run'],
      JSON.stringify({ agent: store.agent('worker'), logs }),
    );
    assert.equal(logs.length, 3);
    assert.equal(store.agent('worker').status, 'error');
    assert.equal(store.inbox('worker').length, 1);
    assert.match(sent.at(-1).text, /retried this turn 3 times after model gateway 5xx errors/);
  });
}

test('codex retries after a warning item, which is neither output nor a tool call', async (t) => {
  const adapter = adapters.find((item) => item.format === 'codex');
  const { store, runs, start, complete } = await fixture(t, adapter, [
    failed(adapter, { prefix: adapter.warning }),
    { stdout: adapter.success, code: 0 },
  ]);
  start();
  await complete();
  assert.deepEqual(await runs(), ['run', 'run']);
  assert.equal(store.agent('worker').status, 'idle', store.agent('worker').lastError);
});

test('a status code elsewhere in the text does not make a 401 a gateway 5xx', async (t) => {
  const adapter = adapters[0];
  const text = 'API Error: 401 local proxy: upstream request failed (10.0.0.1:500)';
  const { store, logs, runs, start, complete } = await fixture(t, adapter, [
    {
      stdout: line({ type: 'result', is_error: true, result: text }),
      code: 1,
    },
  ]);
  start();
  await complete();
  assert.deepEqual(await runs(), ['run']);
  assert.equal(logs.length, 0);
  assert.equal(store.agent('worker').status, 'error');
});

test('stopping during the retry wait signals no process group and leaves no process ID on the agent', async (t) => {
  const adapter = adapters[0];
  const { store, logs, runner, runs, start, complete } = await fixture(t, adapter, [failed(adapter)], {
    delays: [60_000, 60_000, 60_000],
  });
  const kill = process.kill;
  const groupSignals = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0) groupSignals.push([pid, signal]);
    return kill(pid, signal);
  });
  start();
  await until(() => logs.length === 1, 'the retry to be scheduled');
  assert.equal(runner.running('worker').child, null, 'the exited process is not kept');
  runner.stop('worker');
  await complete();
  assert.deepEqual(groupSignals, [], 'the exited process group gets no signal');
  assert.deepEqual(await runs(), ['run']);
  assert.equal(store.agent('worker').status, 'stopped');
});

test('one retry followed by another failure is reported in the notice and the last error', async (t) => {
  const adapter = adapters[0];
  const { store, sent, start, complete } = await fixture(t, adapter, [
    failed(adapter),
    { stdout: line({ type: 'result', is_error: true, result: 'API Error: 401 unauthorized' }), code: 1 },
  ]);
  start();
  await complete();
  assert.match(sent.at(-1).text, /Mu retried this turn 1 time after model gateway 5xx errors\./);
  assert.match(store.agent('worker').lastError, /401 unauthorized\nMu retried this turn 1 time after/);
});

test('a retry backoff waits for Continue when the agent is paused', async (t) => {
  const adapter = adapters[0];
  const { store, logs, runner, pause, runs, start, complete } = await fixture(
    t,
    adapter,
    [failed(adapter), { stdout: adapter.success, code: 0 }],
    { delays: [100, 100, 100] },
  );
  start();
  await until(() => logs.length === 1, 'the first retry to be scheduled');
  pause.pause({ agents: ['worker'] }, 'user');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(await runs(), ['run'], 'the retry does not start while the agent is paused');
  pause.resume({ agents: ['worker'] }, 'user');
  await complete();
  assert.deepEqual(await runs(), ['run', 'run']);
  assert.equal(store.inbox('worker').length, 0);
  assert.equal(runner.active.size, 0);
});

// The long wait: three quick retries, then a retry on every delay of the tail, with a notice when the tail starts and
// another when the gateway answers again.
const longWait = { delays: [0, 0, 0, 0, 0], quickRetries: 3 };

test('a turn that outlasts the quick retries waits for the gateway and goes on when it answers', async (t) => {
  const adapter = adapters[0];
  const {
    store,
    sent: chat,
    logs,
    runs,
    start,
    complete,
  } = await fixture(
    t,
    adapter,
    [
      failed(adapter),
      failed(adapter),
      failed(adapter),
      failed(adapter),
      failed(adapter),
      { stdout: adapter.success, code: 0 },
    ],
    longWait,
  );
  const notices = () => chat.filter(({ from }) => from === 'system');
  start();
  await complete();
  assert.equal((await runs()).length, 6);
  assert.equal(logs.length, 5);
  assert.match(logs[4], /\(5\/5\)/);
  assert.equal(store.agent('worker').status, 'idle', store.agent('worker').lastError);
  await until(() => notices().length === 2, 'the two notices');
  assert.match(
    notices()[0].text,
    /^@user Mu runtime: worker cannot reach the model gateway: its turn on message #\d+ failed/,
  );
  assert.match(notices()[0].text, /tries it again every 0 seconds, for up to 0 seconds/);
  assert.match(
    notices()[1].text,
    /^@user Mu runtime: the model gateway answers again, and worker's turn on message #\d+ goes on after 5 retries\./,
  );
  assert.deepEqual(
    notices().map(({ from, conversationId }) => [from, conversationId]),
    [
      ['system', 'common'],
      ['system', 'common'],
    ],
  );
  assert.ok(
    notices().every(({ text }) => !text.includes('@lead')),
    'a notice that asks for nothing wakes nobody',
  );
});

test('a gateway that answers within the quick retries produces no notice', async (t) => {
  const adapter = adapters[0];
  const {
    sent: chat,
    start,
    complete,
  } = await fixture(
    t,
    adapter,
    [failed(adapter), failed(adapter), failed(adapter), { stdout: adapter.success, code: 0 }],
    longWait,
  );
  const notices = () => chat.filter(({ from }) => from === 'system');
  start();
  await complete();
  assert.deepEqual(notices(), []);
});

test('a gateway that stays down for the whole schedule ends in the failure notice, without a recovery notice', async (t) => {
  const adapter = adapters[0];
  const {
    store,
    sent: chat,
    runs,
    start,
    complete,
  } = await fixture(
    t,
    adapter,
    Array.from({ length: 6 }, () => failed(adapter)),
    longWait,
  );
  const notices = () => chat.filter(({ from }) => from === 'system');
  start();
  await complete();
  assert.equal((await runs()).length, 6);
  assert.equal(store.agent('worker').status, 'error');
  await until(() => notices().length === 2, 'the two notices');
  assert.match(notices()[0].text, /cannot reach the model gateway/);
  assert.match(
    notices()[1].text,
    /could not complete message #\d+: .*\nThe message remains pending; Mu retried this turn 5 times after model gateway 5xx errors\./,
  );
  assert.ok(!notices().some(({ text }) => text.includes('answers again')));
});

test('the long-wait notices of the lead go to its direct chat, which the user reads', async (t) => {
  const adapter = adapters[0];
  const {
    sent: chat,
    start,
    complete,
  } = await fixture(
    t,
    adapter,
    [...Array.from({ length: 4 }, () => failed(adapter)), { stdout: adapter.success, code: 0 }],
    { ...longWait, role: 'lead' },
  );
  const notices = () => chat.filter(({ from }) => from === 'system');
  start();
  await complete();
  await until(() => notices().length === 2, 'the two notices');
  assert.deepEqual(
    notices().map(({ conversationId }) => conversationId),
    ['dm-worker', 'dm-worker'],
  );
});
