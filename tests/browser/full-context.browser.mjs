// A check of a message's full context in a real browser: the button sits in the bottom right corner of the message,
// below its text; a click shows the popover over the button while the author writes the context, then the context
// itself; the keyboard opens it with the focus inside and Escape gives the focus back; in a window too short for it,
// it leaves the button free; the note of the writing agent sweeps and the text opens the popover. It starts a throwaway Mu app
// with a fake chat and an agent CLI that explains, and drives headless Chrome; `npm run test:browser` runs it.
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

test('the full context of a message opens over its button, and the keyboard reaches it', async (t) => {
  const port = await freePort();
  const directory = await shortTempDir(t, 'context-browser');
  // The worker's CLI: it writes the explanation once the test has released it, so that the popover shows the agent
  // writing for as long as the test looks at it. A fixed delay would end whenever a slow runner is busy elsewhere.
  const script = join(directory, 'agent.mjs');
  const release = join(directory, 'release');
  await writeFile(
    script,
    `import { existsSync } from 'node:fs';
for await (const _ of process.stdin);
while (!existsSync(${JSON.stringify(release)})) await new Promise((resolve) => setTimeout(resolve, 20));
console.log(process.env.MU_EXPLAIN_MESSAGE_ID
  ? 'You asked \`worker\` to move the nightly import to the new queue. It is done: the import ran twice on the new queue without errors, and the old queue is still there in case you want to roll back.\\n\\nNothing waits for you. The old queue goes away with \`task-cleanup\` next week, unless you say otherwise.'
  : 'NO_REPLY');
`,
  );
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: join(directory, 'data'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    custom: { fixture: { command: process.execPath, args: [script] } },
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
  await post('/api/agents', { id: 'worker', role: 'worker', adapter: 'fixture', cwd: ROOT, task: '' });
  await post('/api/conversations', { kind: 'room', id: 'work', name: 'Nightly import', members: ['lead', 'worker'] });
  app.store.addMessage('one', 'lead', 'Move the nightly import to the new queue, please.', 'work');
  const report = app.store.addMessage(
    'two',
    'worker',
    'Done. Two runs on the new queue were clean; the old one stays until the cleanup.',
    'work',
  );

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
    await writeFile(join(SHOTS, `full-context-${(shots += 1)}-${name}.png`), Buffer.from(data, 'base64'));
  };
  const center = (selector) =>
    evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
  const click = async (selector) => {
    const point = await center(selector);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId);
    for (const type of ['mousePressed', 'mouseReleased'])
      await browser.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, sessionId);
  };
  const key = async (name, code, keyCode) => {
    for (const type of ['keyDown', 'keyUp'])
      await browser.send(
        'Input.dispatchKeyEvent',
        {
          type,
          key: name,
          code,
          windowsVirtualKeyCode: keyCode,
          ...(type === 'keyDown' && name === 'Enter' && { text: '\r' }),
        },
        sessionId,
      );
  };
  const box = (selector) =>
    evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return null;
      const { top, right, bottom, left, width, height } = element.getBoundingClientRect();
      return { top, right, bottom, left, width, height };
    })()`);
  const button = `#messages [data-message="${report.id}"] button.message-context`;
  const popoverOpen = () => evaluate(`document.getElementById('context-popover').matches(':popover-open')`);

  const load = async () => {
    await browser.send('Page.navigate', { url: `${url}/?token=${app.identity.token}#team-chat` }, sessionId);
    await until('the room is listed', () => evaluate(`Boolean(document.querySelector('[data-conversation="work"]'))`));
    await evaluate(`document.querySelector('#conversation-list [data-conversation="work"]').click()`);
    await until('the report has its button', () => box(button));
  };
  const inside = (outer, inner) =>
    inner.top >= outer.top &&
    inner.bottom <= outer.bottom + 0.5 &&
    inner.left >= outer.left &&
    inner.right <= outer.right;

  // The button is in the corner of the message, below the text, so it covers none of it, and inside the message's own
  // box, so inside the highlight of a new or revealed message. The strip that holds it comes out of the gap to the next
  // message: the text of one message ends as far above the next as before the strip, which is 26px in the default text
  // size, and a theme scales both. A dark and a light theme draw the same layout.
  // Both messages of the room: the request and the report.
  const ids = [report.id - 1, report.id];
  const layout = async (theme) => {
    await evaluate(`localStorage.setItem('mu-theme', ${JSON.stringify(theme)})`);
    await browser.send('Page.reload', {}, sessionId);
    await until('the room is listed', () => evaluate(`Boolean(document.querySelector('[data-conversation="work"]'))`));
    await evaluate(`document.querySelector('#conversation-list [data-conversation="work"]').click()`);
    await until('the report has its button', () => box(button));
    assert.equal(await evaluate(`document.documentElement.dataset.theme`), theme);
    for (const id of ids) {
      const text = await box(`#messages [data-message="${id}"] .message-text`);
      const main = await box(`#messages [data-message="${id}"] .message-main`);
      const corner = await box(`#messages [data-message="${id}"] button.message-context`);
      const where = `${theme}, message #${id}`;
      assert.ok(
        corner.top >= text.bottom - 0.5,
        `${where}: the button ${JSON.stringify(corner)} is below the text ${JSON.stringify(text)}`,
      );
      assert.ok(
        inside(main, corner),
        `${where}: the button ${JSON.stringify(corner)} is in the message ${JSON.stringify(main)}`,
      );
      assert.ok(main.right - corner.right < 8, `${where}: the button is at the right edge of the message`);
      assert.ok(main.bottom - corner.bottom < 1, `${where}: the button is at the bottom of the message`);
    }
    const gap = await evaluate(`(() => {
      const row = document.querySelector('#messages [data-message="${report.id}"]');
      const main = row.querySelector('.message-main');
      return parseFloat(getComputedStyle(main).paddingBottom) + parseFloat(getComputedStyle(row).marginBottom);
    })()`);
    const first = await box(`#messages [data-message="${report.id}"]`);
    const previous = await box(`#messages [data-message="${report.id - 1}"] .message-text`);
    assert.ok(
      Math.abs(first.top - previous.bottom - gap) < 0.5,
      `${theme}: two messages stay ${gap}px apart: ${JSON.stringify(previous)} then ${JSON.stringify(first)}`,
    );
    return gap;
  };
  await load();
  const original = await layout('original');
  assert.equal(original, 26, 'the default text size keeps the 26px that separated two messages');
  const lit = async (theme) => {
    for (const id of ids) {
      const row = `#messages [data-message="${id}"]`;
      for (const state of ['new', 'revealed']) {
        await evaluate(`document.querySelector(${JSON.stringify(row)}).classList.add(${JSON.stringify(state)})`);
        const { background: surface } = await messageTint(evaluate, row);
        assert.notEqual(surface, 'rgba(0, 0, 0, 0)', `${theme}: a ${state} message is highlighted`);
        assert.ok(
          inside(await box(`${row} .message-main`), await box(`${row} button.message-context`)),
          `${theme}: the button is inside the ${state} message #${id}`,
        );
        await evaluate(`document.querySelector(${JSON.stringify(row)}).classList.remove(${JSON.stringify(state)})`);
      }
    }
  };
  await lit('original');
  await layout(LIGHT_THEME);
  await lit(LIGHT_THEME);
  await layout('original');
  await shot('button');

  // The page records the reveals of the popover; it is in place before the agent can finish, which it cannot before
  // the test releases it.
  await evaluate(`(() => {
    window.revealed = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      if (options?.id === 'mu-reveal') window.revealed.push(this.id);
      return animate.call(this, frames, options);
    };
  })()`);
  await click(button);
  await until('the popover opens', popoverOpen);
  await until('the popover says that the worker writes the context', async () =>
    /@worker (is writing|explains this message)/.test(
      await evaluate(`document.getElementById('context-popover').textContent`),
    ),
  );
  await shot('writing');
  // The note sweeps in green while the agent writes; with a wish for less motion it keeps its tint and stands still.
  const sweep = () =>
    evaluate(`(() => {
      const style = getComputedStyle(document.querySelector('#context-popover .context-writing'));
      return { name: style.animationName, image: style.backgroundImage, color: style.backgroundColor };
    })()`);
  const sweeping = await sweep();
  assert.equal(sweeping.name, 'context-sweep');
  assert.match(sweeping.image, /linear-gradient/);
  assert.notEqual(sweeping.color, 'rgba(0, 0, 0, 0)');
  await browser.send(
    'Emulation.setEmulatedMedia',
    { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] },
    sessionId,
  );
  const still = await sweep();
  assert.equal(still.name, 'none');
  assert.equal(still.image, 'none');
  assert.equal(still.color, sweeping.color);
  await browser.send('Emulation.setEmulatedMedia', { features: [] }, sessionId);
  const noteBox = await box('#context-popover');
  // Opening to the note was a reveal of its own; the text that follows is the one to count.
  await evaluate('window.revealed = []');
  await writeFile(release, '');
  await until('the context is written', () => box('#context-popover .context-text'), 15_000);
  assert.deepEqual(await evaluate('window.revealed'), ['context-popover'], 'the popover opens to the text');
  const popover = await box('#context-popover');
  assert.ok(popover.height > noteBox.height, 'the text needs more room than the note');
  const anchor = await box(button);
  assert.ok(
    popover.bottom <= anchor.top,
    `the popover ${JSON.stringify(popover)} is over its button ${JSON.stringify(anchor)}`,
  );
  assert.ok(Math.abs(popover.right - anchor.right) < 1, 'the popover and its button share their right edge');
  assert.ok(popover.top >= 0 && popover.left >= 0, 'the popover stays in the window');
  assert.equal(
    await evaluate(
      `[...document.querySelectorAll('#context-popover .context-text .task-ref, #context-popover .context-text .agent-ref')].length`,
    ),
    1,
    'the agent reference resolves; an unknown task stays code',
  );
  await shot('written');
  assert.equal(app.store.messages(1000, 'work').length, 2, 'the explanation is not posted to the chat');

  // Its button closes it; the keyboard opens it with the focus on its close button, and Escape gives the focus back.
  await click(button);
  await until('the popover closes', async () => !(await popoverOpen()));
  await evaluate(`document.querySelector(${JSON.stringify(button)}).focus()`);
  await key('Enter', 'Enter', 13);
  await until('the popover opens from the keyboard', popoverOpen);
  assert.equal(await evaluate(`document.activeElement.matches('#context-popover [data-context-close]')`), true);
  await key('Escape', 'Escape', 27);
  await until('Escape closes the popover', async () => !(await popoverOpen()));
  assert.equal(await evaluate(`document.activeElement.matches(${JSON.stringify(button)})`), true);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(button)}).dataset.context`), 'ready');

  // A window too short for the popover on either side of its button: it takes the larger side and scrolls, and it
  // leaves the button free, which closes it.
  const height = 280;
  await browser.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1400, height, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  await evaluate(`document.querySelector(${JSON.stringify(button)}).scrollIntoView({ block: 'center' })`);
  await sleep(100);
  await click(button);
  await until('the popover opens in the short window', popoverOpen);
  const short = await box('#context-popover');
  const free = await box(button);
  assert.ok(
    short.bottom <= free.top + 0.5 || short.top >= free.bottom - 0.5,
    `the popover ${JSON.stringify(short)} leaves its button ${JSON.stringify(free)} free`,
  );
  assert.ok(short.top >= 0 && short.bottom <= height, `the popover ${JSON.stringify(short)} is inside the window`);
  assert.ok(
    await evaluate(`(() => {
      const popover = document.getElementById('context-popover');
      return popover.scrollHeight > popover.clientHeight;
    })()`),
    'the popover is too high for either side, and scrolls',
  );
  await shot('short-window');
  await click(button);
  await until('its button closes the popover', async () => !(await popoverOpen()));
});
