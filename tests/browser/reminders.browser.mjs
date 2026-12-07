// A check of the reminder note in a real browser: where it sits in the header of the open conversation, what it says,
// and that it leaves once the reminder is posted. It starts a throwaway Mu app with a fake chat and a fake clock and
// drives headless Chrome over the DevTools protocol; the screenshots go to the directory in SHOTS, when it is set.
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

test('the open room shows its pending reminder beside the message count until Mu posts it', async (t) => {
  let now = Date.parse('2026-12-07T12:00:00Z');
  const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'reminders'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
    clock,
  });
  await app.start();
  t.after(() => app.close());
  const call = async (method, path, body, headers = userHeaders(app)) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok, text);
    return JSON.parse(text);
  };
  for (const id of ['lead', 'worker'])
    await call('POST', '/api/agents', { id, role: id, adapter: 'manual', cwd: ROOT, task: '' });
  await call('POST', '/api/conversations', {
    kind: 'room',
    id: 'work',
    name: 'Work',
    from: 'lead',
    members: ['worker'],
  });
  const lead = { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('lead')}` };
  await call(
    'POST',
    '/api/reminders',
    { at: '2026-12-07 20:40 Europe/Berlin', conversationId: 'work', agentId: 'worker', text: 'Publish the update.' },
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
    await writeFile(join(SHOTS, `reminders-${name}.png`), Buffer.from(data, 'base64'));
  };
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the dashboard', () => evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length > 0`));
  await evaluate(`document.querySelector('.rail-link[data-view="chat"]').click()`);
  await until('the room in the list', () =>
    evaluate(`Boolean(document.querySelector('#conversation-list [data-conversation="work"]'))`),
  );
  await evaluate(`document.querySelector('#conversation-list [data-conversation="work"]').click()`);
  const note = () =>
    evaluate(`(() => {
      const note = document.getElementById('conversation-reminders');
      const count = document.getElementById('chat-count').getBoundingClientRect();
      const box = note.getBoundingClientRect();
      return { hidden: note.hidden, visible: box.width > 0, text: note.textContent, title: note.title,
        beside: Math.abs(box.top - count.top) < 4 && box.right <= count.left, color: getComputedStyle(note).color,
        countColor: getComputedStyle(document.getElementById('chat-count')).color };
    })()`);
  const shown = await until('the reminder note', async () => {
    const value = await note();
    return value.visible && value;
  });
  assert.equal(shown.text, 'Reminder 2026-12-07 20:40 Europe/Berlin (UTC+01:00)');
  assert.equal(shown.title, '2026-12-07 20:40 Europe/Berlin (UTC+01:00) for worker: Publish the update.');
  assert.ok(shown.beside, 'the note sits on the line of the message count, before it');
  assert.equal(shown.color, shown.countColor, 'the note is as quiet as the message count');
  await shot('pending');

  now = Date.parse('2026-12-07T19:40:00Z');
  await app.reminders.deliverDue();
  await until('the note to leave', async () => (await note()).hidden);
  const posted = await until('the posted reminder', () =>
    evaluate(
      `[...document.querySelectorAll('#messages .message-text, #messages [class*="message-body"]')].map((item) => item.textContent).find((text) => text.includes('Publish the update.')) ?? ''`,
    ),
  );
  assert.match(posted, /Publish the update\./);
  await shot('posted');
});
