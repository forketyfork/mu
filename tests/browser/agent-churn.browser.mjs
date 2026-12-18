// A check that the dashboard keeps up with a busy team, in a real browser: hundreds of agents, most of them stopped and a few running
// turns, and their status changing several times a second, as it does while the team works. Every such change reaches
// the page as a batch, and the page must apply it without long tasks that hold up typing. JSDOM cannot show this: it
// computes no styles, so a forced style recalculation costs nothing there. It starts a throwaway Mu app with a fake chat
// and drives headless Chrome over the DevTools protocol. It is not part of `npm test`, because it needs Google Chrome;
// `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, sleep, startBrowser, until } from './support.mjs';

const AGENTS = 600;
const BUSY = 16;
const IDLE = 75;
const ROOMS = 200;
const TASKS = 100;
const MESSAGES = 100;
const CHANGES_PER_SECOND = 10;
const CHURN_MS = 5000;
// Long tasks block input. A computed style read for each live name, which recalculates the style of the whole page, or
// a rebuild of every card and conversation row on each batch, keeps the main thread in long tasks for most of the churn.
const LONG_TASK_BUDGET_MS = 1500;

async function startMu(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'agent-churn'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  const { store } = app;
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  store.updateAgent('lead', { status: 'working' });
  const workers = Array.from({ length: AGENTS - 1 }, (_, index) => `worker-${index}`);
  for (const [index, id] of workers.entries()) {
    store.createAgent({ id, role: 'worker', adapter: 'manual', cwd: ROOT, task: `Task of ${id}` });
    store.updateAgent(id, { status: index < BUSY ? 'working' : index < BUSY + IDLE ? 'idle' : 'stopped' });
  }
  for (let index = 0; index < ROOMS; index += 1)
    store.createConversation({
      kind: 'room',
      id: `room-${index}`,
      name: `Room ${index}`,
      members: ['lead', workers[index % workers.length]],
    });
  for (let index = 0; index < TASKS; index += 1)
    app.tasks.create(
      { title: `Task ${index}`, conversationId: `room-${index % ROOMS}`, agentIds: [workers[index % ROOMS]] },
      'user',
    );
  for (let index = 0; index < MESSAGES; index += 1)
    store.addMessage(
      crypto.randomUUID(),
      index % 2 ? 'lead' : 'user',
      `Message ${index}: @${workers[index % BUSY]} reported on \`task-${index}\`.`,
      'dm-lead',
    );
  await app.start();
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  return { app, workers, url: `http://127.0.0.1:${port}/?token=${app.identity.token}` };
}

test('the dashboard applies a busy team’s status changes without long tasks', { timeout: 300_000 }, async (t) => {
  const { app, workers, url } = await startMu(t);
  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  await browser.send('Page.enable', {}, sessionId);
  const evaluate = async (expression) => {
    const result = await browser.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await browser.send('Page.navigate', { url }, sessionId);
  await until(
    'the agent cards',
    () => evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length >= ${AGENTS} || undefined`),
    60_000,
  );
  // The lead's chat is open beside the workspace, as the user keeps it, so its names and the conversation list are drawn.
  await evaluate(`document.querySelector('[data-conversation="dm-lead"]').click()`);
  await until('the lead chat', () =>
    evaluate(`document.querySelectorAll('.message[data-message]').length > 0 || undefined`),
  );
  await sleep(1000);

  // A row of the conversation list whose agent never changes, to tell whether the rows were drawn again.
  const quiet = workers[BUSY];
  await evaluate(`(() => {
    window.quietRow = document.querySelector('#conversation-list [data-conversation="dm-${quiet}"]');
    window.longTaskMs = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.longTaskMs += entry.duration;
    }).observe({ type: 'longtask' });
  })()`);
  const total = (CHANGES_PER_SECOND * CHURN_MS) / 1000;
  let sent = 0;
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      const id = workers[sent % BUSY];
      const working = app.store.agent(id).status === 'working';
      app.store.updateAgent(id, { status: working ? 'idle' : 'working' });
      sent += 1;
      if (sent < total) return;
      clearInterval(timer);
      resolve(undefined);
    }, 1000 / CHANGES_PER_SECOND);
    t.after(() => clearInterval(timer));
  });
  // The page has caught up when its live names on the agent cards are those of the agents running a turn now.
  const busyNow = workers.filter((id) => app.store.agent(id).status === 'working').sort();
  await until(
    'the last status change on the page',
    () =>
      evaluate(`JSON.stringify([...document.querySelectorAll('#agent-grid .agent-name.agent-live')]
        .map((name) => name.dataset.agentName).filter((id) => id !== 'lead').sort())`).then(
        (live) => live === JSON.stringify(busyNow) || undefined,
      ),
    60_000,
  );
  // The conversation list shows the same agents running a turn, and its rows were kept.
  const listed =
    await evaluate(`JSON.stringify([...document.querySelectorAll('#conversation-list [data-agent-name].agent-live')]
    .map((name) => name.dataset.agentName).filter((id) => id !== 'lead').sort())`);
  assert.equal(listed, JSON.stringify(busyNow));
  assert.equal(await evaluate('window.quietRow?.isConnected'), true, 'status changes keep the conversation rows');
  const longTaskMs = Math.round(await evaluate('window.longTaskMs'));
  t.diagnostic(`long tasks: ${longTaskMs} ms`);
  assert.ok(
    longTaskMs <= LONG_TASK_BUDGET_MS,
    `${total} status changes in ${CHURN_MS} ms held the page in long tasks for ${longTaskMs} ms`,
  );
});
