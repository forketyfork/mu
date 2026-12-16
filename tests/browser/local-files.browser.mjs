// A check, in a real browser, that a path in a message becomes a chip and that its two controls reach the service the
// way a browser sends them: with the dashboard's origin and fetch metadata. The program that opens the item is a stub
// that records its arguments. It starts a throwaway Mu app with a fake chat and drives headless Chrome over the DevTools
// protocol. It is not part of `npm test`, because it needs Google Chrome; `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, startBrowser, until } from './support.mjs';

// Screenshots go to the directory in SHOTS, when it is set.
const SHOTS = process.env.SHOTS;

test('a path in a message opens or reveals its item from the dashboard, and an executable only reveals', async (t) => {
  const port = await freePort();
  const files = await shortTempDir(t, 'local-files-browser');
  await mkdir(join(files, 'final'));
  const video = join(files, 'final', 'auto-merge-demo-music.mp4');
  const script = join(files, 'run.sh');
  await writeFile(video, 'video');
  await writeFile(script, '#!/bin/sh\n', { mode: 0o755 });
  const runs = [];
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'local-files-browser-data'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
    defaultApp: async () => '/System/Applications/QuickTime Player.app',
    runOpen: (command, args, _options, callback) => {
      runs.push([command, ...args]);
      callback(null, '', '');
    },
  });
  await app.start();
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  const created = await fetch(`http://127.0.0.1:${port}/api/agents`, {
    method: 'POST',
    headers: userHeaders(app),
    body: JSON.stringify({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' }),
  });
  assert.equal(created.status, 201, await created.text());
  app.store.addMessage(
    crypto.randomUUID(),
    'lead',
    `Video: ${video} and folder \`${join(files, 'final')}\`, script ${script}, not /api/state.\n\n\`\`\`\n${video}\n\`\`\``,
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
  await until('the chips', () =>
    evaluate(`document.querySelectorAll('#messages .local-file').length >= 3 || undefined`),
  );

  const rendered = await evaluate(`(() => {
    const text = document.querySelector('#messages .message-text');
    return {
      names: [...text.querySelectorAll('.local-file-name')].map((name) => [name.tagName, name.textContent, name.title.split('\\n')[0]]),
      lenses: [...text.querySelectorAll('.local-file-reveal')].map((lens) => lens.textContent),
      fenced: text.querySelector('pre').textContent.trim(),
      text: text.textContent.replace(/\\s+/g, ' '),
    };
  })()`);
  if (SHOTS) {
    await browser.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 1100, height: 520, deviceScaleFactor: 2, mobile: false },
      sessionId,
    );
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SHOTS, 'local-files.png'), Buffer.from(data, 'base64'));
  }
  assert.deepEqual(rendered.names, [
    ['BUTTON', 'auto-merge-demo-music.mp4', video],
    ['BUTTON', 'final', join(files, 'final')],
    ['SPAN', 'run.sh', script],
  ]);
  assert.deepEqual(rendered.lenses, ['🔎', '🔎', '🔎']);
  assert.equal(rendered.fenced, video, 'a fenced code block stays text');
  assert.match(rendered.text, /not \/api\/state\./);

  await evaluate(`document.querySelectorAll('#messages .local-file-name')[0].click()`);
  await until('open', () => runs.length === 1 || undefined);
  await evaluate(`document.querySelectorAll('#messages .local-file-reveal')[2].click()`);
  await until('reveal', () => runs.length === 2 || undefined);
  assert.deepEqual(runs[0].slice(0, 4), ['/usr/bin/open', '-a', '/System/Applications/QuickTime Player.app', '--']);
  assert.notEqual(runs[0][4], video, 'the application gets a link that Mu made, not the path of the agent');
  assert.equal(statSync(runs[0][4]).ino, statSync(video).ino, 'to the file that Mu checked');
  assert.deepEqual(runs[1], ['/usr/bin/open', '-R', '--', script]);

  // Whatever script runs in the page, a request to open the executable is refused.
  const forged = await evaluate(`fetch('/api/local-files/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ${app.identity.token}' },
    body: JSON.stringify({ path: ${JSON.stringify(script)}, action: 'open' }),
  }).then((response) => response.status)`);
  assert.equal(forged, 403);
  assert.equal(runs.length, 2);
});
