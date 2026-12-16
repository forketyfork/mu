// A check of images in chat messages in a real browser, for what JSDOM cannot show: the dashboard's policy lets it draw
// the pictures it fetched with the credential, the viewer shows one large, and the user adds pictures with the file
// picker, a paste and a drop of files from the system before sending them with the text. It starts a throwaway Mu app
// with a fake chat and drives headless Chrome over the DevTools protocol; `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { pngImage } from '../image-fixture.mjs';
import { FakeChat, sleep, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;
const WIDE = pngImage(400, 300, { color: [200, 30, 40] });
const GREEN = pngImage(60, 40, { color: [20, 180, 60] });
const BLUE = pngImage(30, 30, { color: [20, 40, 220] });
const YELLOW = pngImage(50, 20, { color: [230, 200, 20] });

test('the dashboard draws the pictures of messages, and the user sends pictures picked, pasted and dropped', async (t) => {
  const port = await freePort();
  const dataDir = await shortTempDir(t, 'images-browser');
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir,
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  app.runner.holdTurns = true;
  const url = `http://127.0.0.1:${port}`;
  const post = async (path, data, headers = userHeaders(app)) => {
    const response = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(data) });
    const body = await response.json();
    assert.ok(response.ok, `${path}: ${JSON.stringify(body)}`);
    return body;
  };
  await post('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  const shared = await post(
    '/api/messages',
    { conversationId: 'dm-lead', text: 'The chart is ready.', images: [{ data: WIDE.toString('base64') }] },
    { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('lead')}` },
  );

  const browser = await startBrowser(t);
  const downloads = await shortTempDir(t, 'uploads-downloads');
  await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  await browser.send('Page.enable', {}, sessionId);
  await browser.send('DOM.enable', {}, sessionId);
  await browser.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false },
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
    await writeFile(join(SHOTS, `images-${(shots += 1)}-${name}.png`), Buffer.from(data, 'base64'));
  };
  const center = (selector) =>
    evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      element.scrollIntoView({ block: 'center' });
      const box = element.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
  const click = async (selector) => {
    const point = await center(selector);
    for (const type of ['mousePressed', 'mouseReleased'])
      await browser.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, sessionId);
  };
  const key = async (name, code, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp'])
      await browser.send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode }, sessionId);
  };
  // What the policy refuses shows up here rather than as a picture that is merely missing.
  const violations = [];
  await browser.send('Runtime.enable', {}, sessionId);
  browser.on((message) => {
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      violations.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
  });
  await browser.send('Page.navigate', { url: `${url}/?token=${app.identity.token}#team-chat` }, sessionId);
  await until('the lead chat', () =>
    evaluate(`Boolean(document.querySelector('#conversation-list [data-conversation="dm-lead"]'))`),
  );
  await evaluate(`
    window.violations = [];
    document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective + ' ' + event.blockedURI));
    document.querySelector('#conversation-list [data-conversation="dm-lead"]').click();
  `);

  // The thumbnail is drawn from the bytes the dashboard fetched, at its size scaled into 320×240.
  const thumbnail = `#messages [data-message="${shared.id}"] .message-image img`;
  await until('the drawn thumbnail', () =>
    evaluate(
      `(() => { const img = document.querySelector(${JSON.stringify(thumbnail)}); return img?.complete && img.naturalWidth > 0; })()`,
    ),
  );
  assert.deepEqual(
    await evaluate(`(() => {
      const img = document.querySelector(${JSON.stringify(thumbnail)});
      const box = img.getBoundingClientRect();
      return { natural: [img.naturalWidth, img.naturalHeight], shown: [Math.round(box.width), Math.round(box.height)], src: img.src.slice(0, 5) };
    })()`),
    { natural: [400, 300], shown: [320, 240], src: 'blob:' },
  );
  await shot('thumbnail');

  // A click shows it large in the viewer, and Escape closes the viewer.
  await click(`#messages [data-message="${shared.id}"] .message-image`);
  await until('the picture in the viewer', () =>
    evaluate(
      `(() => { const img = document.querySelector('.image-viewer[open] .image-viewer-image'); return img?.complete && img.naturalWidth === 400; })()`,
    ),
  );
  assert.equal(
    await evaluate(`document.querySelector('.image-viewer-caption').textContent`),
    `Image 1 of 1 from lead · Image 1.png · PNG, 400×300, ${(WIDE.length / 1024).toFixed(1)} KiB`,
  );
  assert.equal(
    await evaluate(`Math.round(document.querySelector('.image-viewer-image').getBoundingClientRect().width)`),
    400,
  );
  await click('.image-viewer-download');
  assert.equal(
    await until('the downloaded original image', async () => {
      try {
        return (await readFile(join(downloads, 'Image 1.png'))).equals(WIDE);
      } catch {
        return false;
      }
    }),
    true,
  );
  await shot('viewer');
  await key('Escape', 'Escape', 27);
  await until('the closed viewer', () => evaluate(`!document.querySelector('.image-viewer[open]')`));

  // The file picker: the browser hands the page the files the user chose.
  const files = await shortTempDir(t, 'images-browser-files');
  const picked = join(files, 'green.png'),
    pickedText = join(files, 'notes.md'),
    dropped = join(files, 'yellow.png'),
    droppedText = join(files, 'readme.txt');
  await writeFile(picked, GREEN);
  await writeFile(pickedText, '# picked file\n');
  await writeFile(dropped, YELLOW);
  await writeFile(droppedText, 'dropped file\n');
  const { root } = await browser.send('DOM.getDocument', {}, sessionId);
  const { nodeId } = await browser.send(
    'DOM.querySelector',
    { nodeId: root.nodeId, selector: '#file-input' },
    sessionId,
  );
  await browser.send('DOM.setFileInputFiles', { nodeId, files: [picked, pickedText] }, sessionId);
  await until('the picked files in the composer', () =>
    evaluate(`document.querySelectorAll('#composer-files .composer-file').length === 2`),
  );

  // A paste of a copied picture, as a screenshot to the clipboard gives one.
  await evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(BLUE.toString('base64'))}), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    data.items.add(new File([bytes], '', { type: 'image/png' }));
    const input = document.querySelector('#message-input');
    input.focus();
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
  // A drop of a file from the system onto the messages.
  const target = await center('#messages');
  const drag = { items: [], files: [dropped, droppedText], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await browser.send('Input.dispatchDragEvent', { type, ...target, data: drag }, sessionId);
  await until('six files in the composer, with each picture drawn', () =>
    evaluate(`(() => {
      const pictures = [...document.querySelectorAll('#composer-files .composer-file-picture')];
      return document.querySelectorAll('#composer-files .composer-file').length === 6 && pictures.length === 4 && pictures.every((img) => img.complete && img.naturalWidth > 0);
    })()`),
  );
  assert.deepEqual(
    await evaluate(
      `[...document.querySelectorAll('#composer-files .composer-file-name')].map((item) => item.textContent)`,
    ),
    ['green.png', 'notes.md', 'image.png', 'pasted-image-4.png', 'yellow.png', 'readme.txt'],
  );
  assert.equal(await evaluate(`document.querySelector('#team-chat').classList.contains('dropping')`), false);
  // A file dropped outside the chat leaves the dashboard and its pictures in place instead of being opened.
  const navigations = [];
  browser.on((message) => {
    if (['Page.frameRequestedNavigation', 'Page.frameStartedNavigating'].includes(message.method))
      navigations.push(message.params.url);
  });
  const rail = await center('.rail');
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await browser.send('Input.dispatchDragEvent', { type, ...rail, data: drag }, sessionId);
  await sleep(1000);
  assert.deepEqual(navigations, []);
  assert.equal(await evaluate(`document.querySelectorAll('#composer-files .composer-file').length`), 6);
  // The strip sits in the composer box, inside its width.
  assert.equal(
    await evaluate(`(() => {
      const box = document.querySelector('.composer-box').getBoundingClientRect();
      const strip = document.querySelector('#composer-files').getBoundingClientRect();
      return strip.left >= box.left && strip.right <= box.right && strip.top >= box.top && strip.bottom <= box.bottom;
    })()`),
    true,
  );
  await shot('composer');

  await evaluate(`(() => {
    const input = document.querySelector('#message-input');
    input.value = 'Three more.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click('#send-message');
  const sent = await until('the posted message', () =>
    app.store.messages(10).find((message) => message.from === 'user' && message.text === 'Three more.'),
  );
  assert.deepEqual(
    [1, 2, 3, 4].map((position) => app.store.messageImage(sent.id, position)),
    [GREEN, BLUE, BLUE, YELLOW],
  );
  assert.deepEqual(
    sent.files.map(({ name }) => name),
    ['green.png', 'notes.md', 'image.png', 'pasted-image-4.png', 'yellow.png', 'readme.txt'],
  );
  assert.ok(sent.files.every(({ path }) => path.startsWith(join(dataDir, 'uploads'))));
  assert.match(sent.text, /^Three more\./);
  await until('the empty composer', () =>
    evaluate(`document.querySelector('#composer-files').hidden && !document.querySelector('#message-input').value`),
  );
  await until('the sent pictures drawn under the message', () =>
    evaluate(`(() => {
      const pictures = [...document.querySelectorAll('#messages [data-message="${sent.id}"] .message-image img')];
      return pictures.length === 4 && pictures.every((img) => img.complete && img.naturalWidth > 0);
    })()`),
  );
  await until('the generic files under their message', () =>
    evaluate(
      `document.querySelectorAll('#messages [data-message="${sent.id}"] .message-files .message-file').length === 2`,
    ),
  );
  await click(`#messages [data-message="${sent.id}"] .message-file-download`);
  assert.equal(
    await until('the downloaded original file', async () => {
      try {
        return (await readFile(join(downloads, 'notes.md'), 'utf8')) === '# picked file\n';
      } catch {
        return false;
      }
    }),
    true,
  );
  await shot('sent');
  assert.deepEqual(await evaluate(`window.violations`), []);
  assert.deepEqual(violations, []);
});
