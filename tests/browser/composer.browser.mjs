// What JSDOM cannot show about the message box: whether the window shows all of it, also in a short window and beside
// the notice that asks for a reload, and what a real reload leaves in it. It starts a throwaway Mu app with a fake chat
// and drives headless Chrome. The screenshots go to the directory in SHOTS, when it is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, sleep, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;

async function openedChat(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'composer'),
    ircPort: await freePort(),
    pricing: offlinePricing(),
    chatFactory: (options) => new FakeChat(options),
    platform: 'darwin',
  });
  await app.start();
  t.after(() => app.close());
  const url = `http://127.0.0.1:${port}`;
  const post = async (path, body) => {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: userHeaders(app),
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201, await response.text());
  };
  await post('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  await post('/api/conversations', { kind: 'room', id: 'work', name: 'Work', from: 'lead', members: [] });
  await post('/api/conversations', { kind: 'room', id: 'docs', name: 'Docs', from: 'lead', members: [] });
  for (let index = 0; index < 12; index += 1)
    app.store.addMessage(crypto.randomUUID(), 'lead', `Message ${index}\n\nwith a second paragraph`, 'dm-lead');

  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}) => browser.send(method, params, sessionId);
  await send('Page.enable');
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const loaded = () =>
    until('the dashboard', () =>
      evaluate(
        `!window.beforeReload && Boolean(document.querySelector('#conversation-list [data-conversation="docs"]'))`,
      ),
    );
  await send('Page.navigate', { url: `${url}/?token=${app.identity.token}#team-chat` });
  await loaded();
  return {
    send,
    evaluate,
    async reload() {
      await evaluate('window.beforeReload = true');
      await send('Page.reload');
      await loaded();
    },
    async select(id) {
      await evaluate(`document.querySelector('#conversation-list [data-conversation="${id}"]').click()`);
      await until(`the conversation ${id}`, () =>
        evaluate(`document.querySelector('#conversation-list .selected')?.dataset.conversation === '${id}'`),
      );
    },
    async type(text) {
      await evaluate(`document.getElementById('message-input').focus()`);
      await send('Input.insertText', { text });
    },
    text: () => evaluate(`document.getElementById('message-input').value`),
    async shot(name) {
      if (!SHOTS) return;
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(SHOTS, `composer-${name}.png`), Buffer.from(data, 'base64'));
    },
  };
}

test('the window shows the whole message box, with and without the notice that asks for a reload', async (t) => {
  const { send, evaluate, shot } = await openedChat(t);
  const measure = `(() => {
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
    const box = rect('#message-form');
    const button = rect('#send-message');
    const hit = document.elementFromPoint(button.left + button.width / 2, button.bottom - 2);
    return {
      bottom: Math.round(box.bottom - innerHeight),
      top: box.top >= rect('.chat-header').bottom - 1,
      sendInReach: Boolean(hit?.closest('#send-message')),
      pageScrolls: document.documentElement.scrollHeight > innerHeight,
      notice: Math.round(rect('#reload-notice').height),
    };
  })()`;
  for (const layout of ['classic', 'reimagined']) {
    if (layout === 'reimagined') await evaluate(`document.getElementById('layout-switch').click()`);
    for (const [width, height] of [
      [1500, 900],
      [1500, 500],
      [1000, 500],
      [800, 500],
    ])
      for (const notice of [false, true]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await evaluate(`(() => {
          const notice = document.getElementById('reload-notice');
          notice.textContent = 'Mu was updated, and this page is too old to show everything. Reload this page.';
          notice.hidden = ${!notice};
          scrollTo(0, 0);
        })()`);
        await sleep(100);
        // Below 1360 px the index of Reimagined lies over the box until the reader goes to the box.
        await evaluate(`document.activeElement.blur(); document.getElementById('message-input').focus()`);
        const measured = await evaluate(measure);
        const where = `${layout}, ${width}x${height}, notice ${notice}: ${JSON.stringify(measured)}`;
        await shot(`${layout}-${width}x${height}${notice ? '-notice' : ''}`);
        assert.equal(measured.notice > 0, notice, where);
        assert.equal(measured.bottom, 0, `the box ends where the window ends: ${where}`);
        assert.equal(measured.top, true, `the box does not cover the header: ${where}`);
        assert.equal(measured.sendInReach, true, where);
        assert.equal(measured.pageScrolls, false, where);
      }
  }
});

test('a reload keeps the unsent text of every conversation, and brings back none that was sent or emptied', async (t) => {
  const { send, evaluate, reload, select, type, text } = await openedChat(t);
  const marked = () =>
    evaluate(
      `[...document.querySelectorAll('#conversation-list .has-draft')].map((item) => item.dataset.conversation).sort()`,
    );
  await type('For the lead');
  await select('work');
  await type('For the room\nwith a second line');
  await select('docs');
  await type('Open when the page reloads');
  await reload();
  assert.deepEqual(await marked(), ['dm-lead', 'docs', 'work']);
  assert.equal(await text(), 'For the lead', 'each text is back in its own conversation');
  await select('work');
  assert.equal(await text(), 'For the room\nwith a second line');
  await select('docs');
  assert.equal(await text(), 'Open when the page reloads');

  await evaluate(`document.getElementById('message-input').select()`);
  for (const type of ['keyDown', 'keyUp'])
    await send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await until('the emptied box', async () => (await text()) === '');
  await select('work');
  await evaluate(`document.getElementById('send-message').click()`);
  await until('the sent message', async () => (await text()) === '');
  await reload();
  assert.deepEqual(await marked(), ['dm-lead']);
  for (const id of ['work', 'docs']) {
    await select(id);
    assert.equal(await text(), '', id);
  }
});
