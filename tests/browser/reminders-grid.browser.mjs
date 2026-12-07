// A check of the reminders list on the overview in a real browser: the cards wrap into a grid of three per row on a wide
// window, two on a medium one and one on a narrow one, and a card in edit mode takes the whole row. It starts a throwaway
// Mu app with a fake chat and a fake clock and drives headless Chrome over the DevTools protocol; the screenshots go to
// the directory in SHOTS, when it is set.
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

test('the reminders on the overview wrap into a grid and an edited card spans the row', async (t) => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'reminders-grid'),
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
  const texts = ['Publish the update.', 'Check the release notes.', 'Ask for a review.', 'Close the milestone.'];
  for (const [index, text] of texts.entries())
    await call(
      'POST',
      '/api/reminders',
      {
        at: `2026-12-${String(8 + index).padStart(2, '0')}T09:00+01:00`,
        conversationId: 'work',
        agentId: 'worker',
        text,
      },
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
    await writeFile(join(SHOTS, `reminders-grid-${name}.png`), Buffer.from(data, 'base64'));
  };
  const resize = (width) =>
    browser.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height: 900, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
  // The cards by line: the number of cards that share a top edge, line by line, and the widest card as a share of the list.
  const layout = () =>
    evaluate(`(() => {
      const list = document.getElementById('reminder-list').getBoundingClientRect();
      const boxes = [...document.querySelectorAll('#reminder-list .reminder-row')].map((row) => row.getBoundingClientRect());
      const lines = [];
      for (const box of boxes) {
        const line = lines.find((top) => Math.abs(top.top - box.top) < 2);
        if (line) line.count += 1;
        else lines.push({ top: box.top, count: 1 });
      }
      return {
        perLine: lines.map((line) => line.count),
        widest: Math.max(...boxes.map((box) => box.width)) / list.width,
        inside: boxes.every((box) => box.left >= list.left - 1 && box.right <= list.right + 1),
      };
    })()`);
  const settled = async (label, wanted) =>
    until(label, async () => {
      const value = await layout();
      return JSON.stringify(value.perLine) === JSON.stringify(wanted) && value;
    });

  await resize(1500);
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the cards', () => evaluate(`document.querySelectorAll('#reminder-list .reminder-row').length === 4`));

  const wide = await settled('three cards on a line, then one', [3, 1]);
  assert.ok(wide.widest < 0.4, `a card takes a third of the list, not ${wide.widest}`);
  assert.ok(wide.inside, 'the cards stay inside the list');
  await shot('wide');

  await resize(800);
  const medium = await settled('two cards on a line', [2, 2]);
  assert.ok(medium.widest < 0.55, `a card takes a half of the list, not ${medium.widest}`);

  await resize(480);
  const narrow = await settled('one card on a line', [1, 1, 1, 1]);
  assert.ok(narrow.inside, 'the cards stay inside the list');
  await shot('narrow');

  await resize(1500);
  await settled('three cards on a line again', [3, 1]);
  await evaluate(`document.querySelector('#reminder-list [data-action="edit"]').click()`);
  const editing = await settled('the form alone on its line, the other three below', [1, 3]);
  assert.ok(editing.widest > 0.99, `the card in edit mode spans the list, not ${editing.widest}`);
  assert.ok(editing.inside, 'the form stays inside the list');
  await shot('editing');
});
