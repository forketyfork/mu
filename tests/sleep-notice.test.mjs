import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Runner } from '../src/runner.mjs';
import { readTurn } from '../src/adapters.mjs';
import { createSleepNoticeHandler } from '../src/sleep-notices.mjs';
import { ROOT } from '../src/server.mjs';
import { temporaryMuHome } from './isolation.mjs';
import { testIdentity } from './identity-fixture.mjs';

const WALL_START = 1_800_000_000_000;
const GAP = {
  durationMs: 5 * 60_000 + 1000,
  startTime: 1000,
  endTime: 5 * 60_000 + 2000,
  wallStart: WALL_START,
  wallEnd: WALL_START + 5 * 60_000 + 1000,
};

/** @returns {{promise: Promise<any>, resolve: (value?: any) => void, reject: (reason?: any) => void}} */
function deferred() {
  /** @type {(value?: any) => void} */
  let resolve = () => {};
  /** @type {(reason?: any) => void} */
  let reject = () => {};
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function fixture(t, { conversationId = 'task-room' } = {}) {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: 'Coordinate' });
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'fixture', cwd: ROOT, task: 'Handle the request' });
  if (conversationId === 'task-room')
    store.createConversation({
      id: conversationId,
      kind: 'room',
      name: 'Task room',
      members: ['user', 'lead', 'worker'],
      createdBy: 'lead',
    });
  else {
    store.ensureDirect('worker');
    store.ensureDirect('lead');
  }
  const message = store.addMessage('trigger', 'user', '@worker Handle the request', conversationId);
  const sent = [];
  const sleepNotice = deferred();
  const chat = {
    state: { connected: true },
    async send(from, text, conversationId) {
      sent.push({ from, text, conversationId });
      const saved = store.addMessage(`sent-${sent.length}`, from, text, conversationId);
      if (text.includes('event-loop gap')) sleepNotice.resolve();
      return saved;
    },
  };
  let now = 1000;
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity: testIdentity(t),
    store,
    chat: /** @type {any} */ (chat),
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    custom: { fixture: { command: process.execPath, args: [] } },
    now: () => now,
  });
  const reportGap = createSleepNoticeHandler({ store, chat, turnRecords: () => runner.turnRecords() });
  t.after(async () => {
    runner.close();
    await Promise.all([...runner.active.values()].map((entry) => entry.done));
    store.close();
  });
  return { runner, sent, sleepNotice, message, reportGap, setNow: (value) => (now = value) };
}

test('a failed turn that crossed a long event-loop gap gets one notice with its message and gap', async (t) => {
  const { runner, sent, sleepNotice, message, reportGap, setNow } = await fixture(t);
  const executionStarted = deferred();
  const execution = deferred();
  runner.execute = async () => {
    executionStarted.resolve();
    return execution.promise;
  };

  runner.kick();
  const entry = runner.active.get('worker');
  assert.ok(entry);
  reportGap(GAP);
  reportGap(GAP);
  await executionStarted.promise;
  setNow(GAP.endTime);
  execution.reject(new Error('CLI stopped after wake'));
  await entry.done;
  await sleepNotice.promise;

  const notices = sent.filter(({ text }) => text.includes('event-loop gap'));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].from, 'system');
  assert.equal(notices[0].conversationId, 'task-room');
  assert.match(notices[0].text, /agent `worker`/);
  assert.match(notices[0].text, new RegExp(`#${message.id}`));
  assert.match(notices[0].text, /5 minutes 1 second/);
  assert.match(notices[0].text, new RegExp(new Date(GAP.wallStart).toISOString()));
  assert.match(notices[0].text, /did not resume it/);
  assert.equal(runner.store.agent('worker').status, 'error');
});

for (const reply of ['@user Work completed.', 'NO_REPLY'])
  test(`a turn that finishes normally with ${reply === 'NO_REPLY' ? 'NO_REPLY' : 'a reply'} gets no sleep notice`, async (t) => {
    const { runner, sent, message, reportGap, setNow } = await fixture(t);
    const executionStarted = deferred();
    const execution = deferred();
    runner.execute = async () => {
      executionStarted.resolve();
      return execution.promise;
    };

    runner.kick();
    const entry = runner.active.get('worker');
    assert.ok(entry);
    reportGap(GAP);
    await executionStarted.promise;
    setNow(GAP.endTime);
    execution.resolve(readTurn('text', reply));
    await entry.done;

    assert.equal(
      sent.some(({ text }) => text.includes('event-loop gap')),
      false,
    );
    assert.equal(runner.store.inbox('worker').length, 0);
    assert.ok(message.id > 0);
  });

test('a failure completed before the monitor callback is still matched to the gap it crossed', async (t) => {
  const { runner, sent, sleepNotice, reportGap, setNow } = await fixture(t);
  const executionStarted = deferred();
  const execution = deferred();
  runner.execute = async () => {
    executionStarted.resolve();
    return execution.promise;
  };

  runner.kick();
  const entry = runner.active.get('worker');
  assert.ok(entry);
  await executionStarted.promise;
  setNow(GAP.endTime);
  execution.reject(new Error('CLI exited without a reply'));
  await entry.done;
  reportGap(GAP);
  await sleepNotice.promise;

  assert.equal(sent.filter(({ text }) => text.includes('event-loop gap')).length, 1);
  assert.equal(entry.outcome, 'error');
});

test('a failure that ended before the gap does not get a sleep notice', async (t) => {
  const { runner, sent, reportGap, setNow } = await fixture(t);
  const executionStarted = deferred();
  const execution = deferred();
  runner.execute = async () => {
    executionStarted.resolve();
    return execution.promise;
  };

  runner.kick();
  const entry = runner.active.get('worker');
  assert.ok(entry);
  await executionStarted.promise;
  setNow(2000);
  execution.reject(new Error('An earlier failure'));
  await entry.done;
  reportGap({ ...GAP, startTime: 2001 });

  assert.equal(
    sent.some(({ text }) => text.includes('event-loop gap')),
    false,
  );
});

test('a failure notice held across a gap does not make an earlier error look like a sleep interruption', async (t) => {
  const { runner, sent, reportGap, setNow } = await fixture(t);
  const executionStarted = deferred();
  const execution = deferred();
  const failureNoticeStarted = deferred();
  const releaseFailureNotice = deferred();
  const send = runner.chat.send.bind(runner.chat);
  runner.chat.send = async (from, text, conversationId, meta) => {
    if (from === 'system' && !text.includes('event-loop gap')) {
      failureNoticeStarted.resolve();
      await releaseFailureNotice.promise;
    }
    return send(from, text, conversationId, meta);
  };
  runner.execute = async () => {
    executionStarted.resolve();
    return execution.promise;
  };

  runner.kick();
  const entry = runner.active.get('worker');
  assert.ok(entry);
  await executionStarted.promise;
  setNow(2000);
  execution.reject(new Error('Failure before the gap'));
  await failureNoticeStarted.promise;
  setNow(3000);
  reportGap({ ...GAP, startTime: 2001 });
  releaseFailureNotice.resolve();
  await entry.done;

  assert.equal(
    sent.some(({ text }) => text.includes('event-loop gap')),
    false,
  );
});

test('a private agent turn alerts the lead in the lead chat', async (t) => {
  const { runner, sent, sleepNotice, reportGap, setNow } = await fixture(t, { conversationId: 'dm-worker' });
  const executionStarted = deferred();
  const execution = deferred();
  runner.execute = async () => {
    executionStarted.resolve();
    return execution.promise;
  };

  runner.kick();
  const entry = runner.active.get('worker');
  assert.ok(entry);
  reportGap(GAP);
  await executionStarted.promise;
  setNow(GAP.endTime);
  execution.reject(new Error('CLI stopped after wake'));
  await entry.done;
  await sleepNotice.promise;

  const notice = sent.find(({ text }) => text.includes('event-loop gap'));
  assert.equal(notice?.conversationId, 'dm-lead');
  assert.match(notice?.text || '', /in dm-worker; the lead is not a member/);
});
