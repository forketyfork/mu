// A check, in a real browser with the real Markdown renderer, that a task ID links whether or not it keeps its
// backticks. It starts a throwaway Mu app with a fake chat and drives headless Chrome over the DevTools protocol. It is
// not part of `npm test`, because it needs Google Chrome; `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, startBrowser, until } from './support.mjs';

const TASK_ID = 'task-1a2b3c4d';

test('a task ID in a message links to its task with or without backticks', async (t) => {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'task-id-links'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  const post = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: userHeaders(app),
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201, await response.text());
  };
  await post('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  await post('/api/conversations', { kind: 'room', id: 'work', name: 'Work', from: 'lead', members: [] });
  await post('/api/tasks', { id: TASK_ID, title: 'Ship the fix', conversationId: 'work', from: 'lead' });
  app.store.addMessage(
    crypto.randomUUID(),
    'lead',
    `Done: \`${TASK_ID}\` and ${TASK_ID}, but not task-ffffffff or @${TASK_ID}.`,
    'dm-lead',
  );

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
  await until('the dashboard', () =>
    evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length > 0 || undefined`),
  );
  await evaluate(`document.querySelector('.rail-link[data-view="chat"]').click()`);
  await until('the message', () =>
    evaluate(`document.querySelectorAll('#messages .message').length >= 1 || undefined`),
  );

  const body = await evaluate(`(() => {
    const text = document.querySelector('#messages .message-text');
    return {
      links: [...text.querySelectorAll('a.task-ref')].map((link) => link.textContent),
      text: text.textContent.trim(),
    };
  })()`);
  assert.deepEqual(body.links, ['Ship the fix', 'Ship the fix'], 'both the backticked and the bare ID link');
  assert.equal(body.text, `Done: Ship the fix and Ship the fix, but not task-ffffffff or @${TASK_ID}.`);

  await evaluate(`document.querySelectorAll('#messages a.task-ref')[1].click()`);
  await until('the task to open', () =>
    evaluate(`document.querySelector('[data-task="${TASK_ID}"]') !== null || undefined`),
  );
});
