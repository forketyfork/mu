// Checks that the live dashboard shows a scheduled gateway retry on its agent card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, startBrowser, until } from './support.mjs';

test('a scheduled gateway retry is visible on the agent card', async (t) => {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'gateway-retry-browser'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
  });
  await app.start();
  t.after(() => {
    app.runner.active.delete('worker');
    return app.close();
  });
  app.store.createAgent({ id: 'worker', role: 'worker', adapter: 'claude', cwd: ROOT, task: '' });
  app.runner.active.set('worker', {
    agentId: 'worker',
    child: null,
    stopped: false,
    conversationId: 'common',
    messageIds: [],
    startedAt: performance.now(),
    gatewayRetry: { attempt: 1, limit: 3 },
  });
  app.store.changed(['agents', 'worker']);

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

  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the gateway retry note', () =>
    evaluate(`document.querySelector('[data-agent="worker"] .agent-note')?.textContent === 'Gateway retry 1/3'`),
  );
  assert.equal(
    await evaluate(`document.querySelector('[data-agent="worker"] .agent-note')?.textContent`),
    'Gateway retry 1/3',
  );
});
