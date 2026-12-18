// A check of the "Waiting for you" cards in a real browser: each card shows its age and a Done control that stays inside
// the card, and a click on Done removes the card and tells the lead in the direct chat. It starts a throwaway Mu app with
// a fake chat and drives headless Chrome over the DevTools protocol; the screenshots go to the directory in SHOTS, when
// it is set.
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

test('Done on a waiting card removes it, tells the lead, and the card stays tidy at every width', async (t) => {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'waiting-dismiss'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  t.after(() => app.close());
  const call = async (method, path, body, headers = userHeaders(app)) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok, text);
    return JSON.parse(text);
  };
  await call('POST', '/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  const lead = { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('lead')}` };
  await call('POST', '/api/conversations', {
    kind: 'room',
    id: 'work',
    name: 'Work',
    from: 'lead',
    members: [],
    sourceConversationId: 'dm-lead',
  });
  const task = await call(
    'POST',
    '/api/tasks',
    { title: 'Ship the release', conversationId: 'work', agentIds: [], from: 'lead' },
    lead,
  );
  const texts = [
    'Release 1.2 waiting for your approval to push',
    'Naming of the project waiting for your choice',
    'Four fixes to the export script wait for your merge',
  ];
  const question = app.store.addMessage('ask-1', 'lead', 'May I push release 1.2?', 'work');
  // The first card carries both links, the widest it gets; the second only the message.
  for (const [index, text] of texts.entries())
    await call(
      'POST',
      '/api/waiting',
      { text, ...(index === 0 ? { taskId: task.id } : {}), ...(index < 2 ? { messageId: question.id } : {}) },
      lead,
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
  const shot = async (name) => {
    if (!SHOTS) return;
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SHOTS, `waiting-dismiss-${name}.png`), Buffer.from(data, 'base64'));
  };
  const resize = (width) =>
    browser.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height: 900, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
  // Whether every control of every card lies inside the card, and the text left for the sentence.
  const fits = () =>
    evaluate(`(() => [...document.querySelectorAll('.waiting-card')].map((card) => {
      const box = card.getBoundingClientRect();
      const inside = [...card.children].every((child) => {
        const rect = child.getBoundingClientRect();
        return rect.left >= box.left - 1 && rect.right <= box.right + 1;
      });
      return { inside, sentence: card.querySelector('.waiting-text').getBoundingClientRect().width };
    }))()`);

  for (const width of [1500, 800, 420]) {
    await resize(width);
    await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
    await until('the cards', () => evaluate(`document.querySelectorAll('.waiting-card').length === 3`));
    const cards = await fits();
    assert.ok(
      cards.every((card) => card.inside),
      `a control sticks out of its card at ${width}px`,
    );
    assert.ok(
      cards.every((card) => card.sentence >= 100),
      `the sentence keeps room at ${width}px: ${JSON.stringify(cards)}`,
    );
    await shot(`width-${width}`);
  }
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.waiting-age')].map((age) => age.textContent)`), [
    'just now',
    'just now',
    'just now',
  ]);

  await resize(1500);
  await evaluate(`document.querySelector('.waiting-message').click()`);
  await until('the message to be shown', () =>
    evaluate(`Boolean(document.querySelector('#messages [data-message="${question.id}"].revealed'))`),
  );
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the cards', () => evaluate(`document.querySelectorAll('.waiting-card').length === 3`));
  const before = app.store.messages(50, 'dm-lead').length;
  await evaluate(`document.querySelectorAll('.waiting-done')[1].click()`);
  await until('the card to go', () => evaluate(`document.querySelectorAll('.waiting-card').length === 2`));
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.waiting-text')].map((card) => card.textContent)`), [
    texts[0],
    texts[2],
  ]);
  const notice = app.store.messages(50, 'dm-lead').slice(before);
  assert.equal(notice.length, 1);
  assert.deepEqual(notice[0].mentions, ['lead']);
  assert.ok(notice[0].text.includes(texts[1]));
  assert.deepEqual(
    app.waiting.list().map((card) => card.text),
    [texts[0], texts[2]],
  );
  await shot('after-done');
});
