// A check of neighboring tinted messages in a real browser: the highlight of a new or revealed message and the tint of
// a pointed one sit in the message's own box, so two messages one above the other, tinted at once, touch no border of
// each other, and the tint moves nothing, in a dark and a light theme. It starts a throwaway Mu app with a fake chat and
// drives headless Chrome; `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, messageTint, sleep, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;
const LIGHT_THEME = 'seed-2533678612';

test('neighboring tinted messages do not overlap, and the tint moves nothing', async (t) => {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'adjacent-tints'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
  });
  await app.start();
  t.after(() => app.close());
  const url = `http://127.0.0.1:${port}`;
  const post = async (path, data) => {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: userHeaders(app),
      body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.ok(response.ok, `${path}: ${JSON.stringify(body)}`);
    return body;
  };
  await post('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  await post('/api/agents', { id: 'worker', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  await post('/api/conversations', { kind: 'room', id: 'work', name: 'Nightly import', members: ['lead', 'worker'] });
  // Long enough to wrap in a narrow window, with a word that cannot break, as a path or an address is.
  const long = (what) =>
    `${what} the nightly import to the new queue, then compare both runs line by line and tell me if anything differs, ` +
    `starting at /var/lib/mu/imports/nightly/2026-12-08/queue-migration/report-with-a-very-long-name.json please.`;
  const first = app.store.addMessage('one', 'lead', long('Move'), 'work');
  const second = app.store.addMessage('two', 'worker', long('Moved'), 'work');
  const third = app.store.addMessage('three', 'lead', 'Thanks. Remove the old queue next week.', 'work');

  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  await browser.send('Page.enable', {}, sessionId);
  await browser.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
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
    await sleep(300);
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SHOTS, `adjacent-${(shots += 1)}-${name}.png`), Buffer.from(data, 'base64'));
  };
  const row = (message) => `#messages [data-message="${message.id}"]`;
  const pointAt = async (selector) => {
    const point = await evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId);
  };
  const classes = (message, action, names) =>
    evaluate(
      `document.querySelector(${JSON.stringify(row(message))}).classList.${action}(...${JSON.stringify(names)})`,
    );
  const load = async () => {
    await until('the room is listed', () => evaluate(`Boolean(document.querySelector('[data-conversation="work"]'))`));
    await evaluate(`document.querySelector('#conversation-list [data-conversation="work"]').click()`);
    await until('the messages are drawn', () =>
      evaluate(`Boolean(document.querySelector(${JSON.stringify(row(third))}))`),
    );
  };
  await browser.send('Page.navigate', { url: `${url}/?token=${app.identity.token}#team-chat` }, sessionId);
  await load();

  // The highlight boxes of two neighbors, top to bottom, with a gap between them that nothing overlaps.
  const apart = (above, below, what) => {
    const [, aboveTop, , aboveHeight] = above.box;
    const [, belowTop] = below.box;
    assert.ok(
      aboveTop + aboveHeight < belowTop,
      `${what}: ${JSON.stringify(above.box)} ends above ${JSON.stringify(below.box)}`,
    );
  };
  const sideways = async (what) =>
    assert.equal(
      await evaluate(`(() => {
        const chat = document.getElementById('messages');
        return chat.scrollWidth > chat.clientWidth || document.documentElement.scrollWidth > innerWidth;
      })()`),
      false,
      `${what}: the chat or the page scrolls sideways`,
    );
  const check = async (name, width) => {
    const theme = `${name} at ${width}px`;
    await browser.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height: 900, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    for (const message of [first, second, third]) await classes(message, 'remove', ['new', 'revealed']);
    await pointAt('#messages');
    const plain = [];
    for (const message of [first, second, third]) plain.push(await messageTint(evaluate, row(message)));
    await sideways(`${theme}, no tint`);
    const lines = await evaluate(`(() => {
      const text = document.querySelector(${JSON.stringify(`${row(second)} .message-text`)});
      return text.getBoundingClientRect().height / parseFloat(getComputedStyle(text).lineHeight);
    })()`);
    if (width < 700) assert.ok(lines >= 2, `${theme}: the long message wraps (${lines} lines)`);

    // Two neighbors tinted at once, whichever way: new and new, new and revealed, and either of them pointed at.
    const cases = [
      ['two new messages', ['new'], ['new'], null],
      ['a new and a revealed message', ['new'], ['revealed'], null],
      ['a new message above a pointed one', ['new'], ['new'], second],
      ['a pointed message above a new one', ['new'], ['new'], first],
    ];
    for (const [what, firstClasses, secondClasses, pointed] of cases) {
      await classes(first, 'add', firstClasses);
      await classes(second, 'add', secondClasses);
      await pointAt(pointed ? `${row(pointed)} button.message-context` : '#messages');
      const now = [await messageTint(evaluate, row(first)), await messageTint(evaluate, row(second))];
      for (const [index, tint] of now.entries())
        assert.notEqual(tint.background, plain[index].background, `${theme}, ${what}: message ${index + 1} is tinted`);
      apart(now[0], now[1], `${theme}, ${what}`);
      await sideways(`${theme}, ${what}`);
      // Nothing moved: the two rows and the message below them are where they were without the tint.
      for (const [index, tint] of now.entries())
        assert.deepEqual(tint.row, plain[index].row, `${theme}, ${what}: the tint moves message ${index + 1}`);
      assert.deepEqual(
        (await messageTint(evaluate, row(third))).row,
        plain[2].row,
        `${theme}, ${what}: moves the next`,
      );
      if (what === 'two new messages') await shot(`${theme}-two-new`);
      if (pointed) await shot(`${theme}-pointed`);
      await classes(first, 'remove', ['new', 'revealed']);
      await classes(second, 'remove', ['new', 'revealed']);
    }
    // The three together.
    for (const message of [first, second, third]) await classes(message, 'add', ['new']);
    await pointAt('#messages');
    const all = [];
    for (const message of [first, second, third]) all.push(await messageTint(evaluate, row(message)));
    apart(all[0], all[1], `${theme}, three new messages`);
    apart(all[1], all[2], `${theme}, three new messages`);
    await sideways(`${theme}, three new messages`);
    await shot(`${theme}-three-new`);
    for (const message of [first, second, third]) await classes(message, 'remove', ['new']);
  };
  // The default and a light theme, and two generated ones, which set other fonts and sizes.
  const themes = [
    ['original', 'original'],
    ['light', LIGHT_THEME],
    ['seed-3205321552', 'seed-3205321552'],
    ['seed-7024703569', 'seed-7024703569'],
  ];
  for (const [name, id] of themes) {
    await evaluate(`localStorage.setItem('mu-theme', ${JSON.stringify(id)})`);
    await browser.send('Page.reload', {}, sessionId);
    await load();
    assert.equal(await evaluate(`document.documentElement.dataset.theme`), id);
    for (const width of [1400, 520]) await check(name, width);
  }
});
