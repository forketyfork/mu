// A check of Pause and Continue in a real browser, for what JSDOM cannot show: that the icons load and draw. That the
// buttons fit the top bar at every width is checked in pages-layout.browser.mjs. It starts a throwaway Mu app with a
// fake chat and drives headless Chrome over the DevTools protocol; the screenshots go to the directory in SHOTS, when
// it is set. It is not part of `npm test`, because it needs Google Chrome; `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;

test('the Pause buttons draw their icons, and pause and continue an agent', async (t) => {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'pause-browser'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
  });
  await app.start();
  t.after(() => app.close());
  // Agents of a real adapter that never get a message, so no turn runs.
  for (const [id, role] of [
    ['lead', 'lead'],
    ['worker', 'worker'],
  ])
    app.store.createAgent({ id, role, adapter: 'claude', cwd: ROOT, task: `Task of ${id}` });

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
  let shots = 0;
  const shot = async (name) => {
    if (!SHOTS) return;
    shots += 1;
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SHOTS, `pause-${shots}-${name}.png`), Buffer.from(data, 'base64'));
  };
  // Whether a glyph draws: it has a size, and the icon its mask names loads.
  const drawn = (selector) =>
    evaluate(`(async () => {
      const glyph = document.querySelector(${JSON.stringify(selector)});
      const box = glyph.getBoundingClientRect();
      const mask = getComputedStyle(glyph).maskImage.match(/url\\("?([^")]+)"?\\)/)?.[1];
      return box.width > 0 && box.height > 0 && Boolean(mask) && (await fetch(mask)).ok;
    })()`);
  const visible = (selector) => evaluate(`!document.querySelector(${JSON.stringify(selector)}).hidden`);

  await browser.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the dashboard', () => evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length === 2`));
  assert.equal(await visible('#pause-all'), true);
  assert.equal(await visible('#continue-all'), false);
  assert.equal(await drawn('#pause-all .glyph'), true, 'the Pause all icon draws');
  assert.equal(await drawn('[data-agent="worker"] [data-action="pause"] .glyph'), true, 'the card icon draws');

  // The card button is pressed from the keyboard, so the focus is on it. Mu draws the card again with the other button
  // in its place, which takes the focus. The answer to the request is held back until then, as on a slow network,
  // where the new state arrives first.
  const held = [];
  browser.on((message) => {
    if (message.method === 'Fetch.requestPaused' && message.sessionId === sessionId)
      held.push(message.params.requestId);
  });
  await browser.send(
    'Fetch.enable',
    { patterns: ['pause', 'continue'].map((action) => ({ urlPattern: `*/api/${action}`, requestStage: 'Response' })) },
    sessionId,
  );
  const focusedAction = () => evaluate(`document.activeElement?.dataset.action ?? document.activeElement?.tagName`);
  const press = async (action, next, done) => {
    await evaluate(`(() => {
      document.getElementById('toast').textContent = '';
      const button = document.querySelector('[data-agent="worker"] [data-action="${action}"]');
      button.focus();
      button.click();
    })()`);
    await until(`the answer to ${action}`, () => held.length === 1);
    await until(`the card with ${next}`, () =>
      evaluate(`Boolean(document.querySelector('[data-agent="worker"] [data-action="${next}"]'))`),
    );
    assert.equal(await focusedAction(), next, `the focus moves from ${action} to ${next} while the request runs`);
    await browser.send('Fetch.continueRequest', { requestId: held.pop() }, sessionId);
    await until(`the ${action} request to end`, () =>
      evaluate(`document.getElementById('toast').textContent === ${JSON.stringify(done)}`),
    );
    assert.equal(await focusedAction(), next, `the focus stays on ${next} after the request`);
  };
  await press('pause', 'continue', 'worker paused.');
  await press('continue', 'pause', 'worker continues.');
  await press('pause', 'continue', 'worker paused.');
  await browser.send('Fetch.disable', {}, sessionId);
  assert.ok(app.store.agent('worker').paused);
  assert.equal(await visible('#continue-all'), true);
  assert.equal(await drawn('#continue-all .glyph'), true, 'the Continue icon draws');
  const badge = await evaluate(`(() => {
    const count = document.getElementById('continue-count');
    const { width, height } = count.getBoundingClientRect();
    return { text: count.textContent, width, height };
  })()`);
  assert.equal(badge.text, '1', 'the badge counts the paused agent');
  assert.ok(
    badge.height > 0 && Math.abs(badge.width - badge.height) <= 1,
    `one digit is round: ${JSON.stringify(badge)}`,
  );
  await shot('paused');

  // The top-bar button that hides once it has done its work hands the focus to the other one.
  const pressTop = async (id) =>
    evaluate(`(() => {
      const button = document.getElementById('${id}');
      button.focus();
      button.click();
    })()`);
  await pressTop('continue-all');
  await until('the continued card', () => evaluate(`!document.querySelector('[data-agent="worker"] .paused-note')`));
  assert.equal(app.store.agent('worker').paused, null);
  assert.equal(await visible('#continue-all'), false);
  assert.equal(await evaluate(`document.activeElement.id`), 'pause-all', 'the focus moves from Continue to Pause all');
  await pressTop('pause-all');
  await until('Pause all to hide', () => evaluate(`document.getElementById('pause-all').hidden`));
  assert.ok(app.store.agent('lead').paused && app.store.agent('worker').paused);
  assert.equal(
    await evaluate(`document.activeElement.id`),
    'continue-all',
    'the focus moves from Pause all to Continue',
  );
  await pressTop('continue-all');
  await until('Continue to hide', () => evaluate(`document.getElementById('continue-all').hidden`));
  assert.equal(await evaluate(`document.activeElement.id`), 'pause-all', 'the focus moves back to Pause all');
});
