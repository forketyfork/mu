// A check of the room label on a lead message in the private chat, in a real browser, for what JSDOM cannot show: that the
// label sits in the message header without widening it, that a long room name is cut, and that a click opens the room. It
// starts a throwaway Mu app with a fake chat and drives headless Chrome over the DevTools protocol; the screenshots go to
// the directory in SHOTS, when it is set. It is not part of `npm test`, because it needs Google Chrome; `npm run
// test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;
const LONG = 'A room whose name is much too long to sit in a message header without being cut';

async function startMu(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'message-stream'),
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
  for (const id of ['lead', 'worker'])
    await post('/api/agents', { id, role: id, adapter: 'manual', cwd: ROOT, task: '' });
  for (const [id, name] of [
    ['soc2', 'Soc2 history'],
    ['long', LONG],
  ])
    await post('/api/conversations', { kind: 'room', id, name, from: 'lead', members: ['worker'] });
  const say = (conversationId, text, turnConversationId, from = 'lead') =>
    app.store.addMessage(crypto.randomUUID(), from, text, conversationId, { turnConversationId });
  return { url: `http://127.0.0.1:${port}/?token=${app.identity.token}`, say };
}

async function openTab(browser, url) {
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
  await until('the dashboard', () =>
    evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length > 0 || undefined`),
  );
  return {
    evaluate,
    async shot(name) {
      if (!SHOTS) return;
      const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      await writeFile(join(SHOTS, `stream-${name}.png`), Buffer.from(data, 'base64'));
    },
  };
}

test('a lead message in the private chat shows its room as a small label that opens the room', async (t) => {
  const mu = await startMu(t);
  const browser = await startBrowser(t);
  const tab = await openTab(browser, mu.url);
  mu.say('dm-lead', 'A reply in its own chat', undefined);
  mu.say('dm-lead', 'PR 54 is ready for your merge', 'soc2');
  mu.say('dm-lead', 'A summary from a room with a long name', 'long');
  await tab.evaluate(`document.querySelector('.rail-link[data-view="chat"]').click()`);
  await until('three messages', () =>
    tab.evaluate(`document.querySelectorAll('#messages .message').length >= 3 || undefined`),
  );

  const rows = await tab.evaluate(`[...document.querySelectorAll('#messages .message')].map((row) => {
    const label = row.querySelector('.message-stream');
    const header = row.querySelector('.message-header').getBoundingClientRect();
    const box = label?.getBoundingClientRect();
    return {
      text: label?.textContent ?? null,
      inside: box ? box.right <= header.right + 1 && box.height < 30 : null,
      cut: label ? label.scrollWidth > label.clientWidth : null,
      ink: label ? getComputedStyle(label).color : null,
      textInk: getComputedStyle(row.querySelector('.message-text')).color,
    };
  })`);
  assert.deepEqual(
    rows.map((row) => row.text),
    [null, 'Soc2 history', LONG],
  );
  assert.deepEqual([rows[1].inside, rows[2].inside], [true, true], 'a label stays inside the header, on one line');
  assert.deepEqual([rows[1].cut, rows[2].cut], [false, true], 'a long name is cut, a short one is not');
  assert.notEqual(rows[1].ink, rows[1].textInk, 'the label is dimmer than the text');
  await tab.shot('chat');

  await tab.evaluate(`document.querySelector('#messages .message-stream[data-stream="soc2"]').click()`);
  await until('the room to open', () =>
    tab.evaluate(`document.getElementById('chat-title').textContent === 'Soc2 history' || undefined`),
  );
  mu.say('soc2', 'A message in the opened room', 'long');
  await until('the message in the room', () =>
    tab.evaluate(`document.querySelectorAll('#messages .message').length === 1 || undefined`),
  );
  assert.equal(await tab.evaluate(`document.querySelectorAll('#messages .message-stream').length`), 0);

  mu.say('dm-worker', 'A worker reports from its turn in a room', 'soc2', 'worker');
  await tab.evaluate(`document.querySelector('#conversation-list [data-conversation="dm-worker"]').click()`);
  await until('the private chat of the worker', () =>
    tab.evaluate(`document.querySelectorAll('#messages .message').length === 1 || undefined`),
  );
  assert.equal(await tab.evaluate(`document.querySelectorAll('#messages .message-stream').length`), 0);
  await tab.shot('worker');
});
