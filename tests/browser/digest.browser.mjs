// A check of the digest in a real browser: the note in the header of the direct chat with the lead and its dropdown,
// the room links in it, and that a typed message gives held results to the lead's reply, so the note leaves. It starts a
// throwaway Mu app with a fake chat and a fake clock and drives headless Chrome over the DevTools protocol; the
// screenshots go to the directory in SHOTS, when it is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { readTurn } from '../../src/adapters.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;

test('held results show in the direct chat header, and a typed message folds them into the lead reply', async (t) => {
  const clock = { now: () => Date.parse('2026-12-11T13:20:00Z'), setTimeout: () => null, clearTimeout: () => {} };
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'digest'),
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
  await call('POST', '/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  await call('POST', '/api/conversations', {
    kind: 'room',
    id: 'soc2',
    name: 'SOC2 export',
    from: 'lead',
    members: [],
  });
  const lead = { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('lead')}` };
  // The lead's session in the room holds the result: the chat turn there is what the item records.
  app.runner.active.set('lead', /** @type {any} */ ({ conversationId: 'soc2' }));
  await call('POST', '/api/digest', { text: 'PR 54 is ready for your merge.' }, lead);
  await call('POST', '/api/digest', { text: 'PR 55 is ready for your merge.\nIt fixes the date column.' }, lead);
  app.runner.active.delete('lead');
  await call('POST', '/api/digest', { text: 'The nightly build is green.' }, lead);
  app.store.updateAgent('lead', { adapter: 'claude' });
  let prompt = '';
  app.runner.execute = async (command, _agent, _message, value) => {
    prompt = value;
    return readTurn(
      command.format,
      JSON.stringify({
        type: 'result',
        result:
          'PR 54 is ready for your merge.\nPR 55 is ready for your merge.\nIt fixes the date column.\nThe nightly build is green.',
      }),
    );
  };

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
    await writeFile(join(SHOTS, `digest-${name}.png`), Buffer.from(data, 'base64'));
  };
  await browser.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  const click = async (selector) => {
    const { x, y } = await evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    })()`);
    const mouse = (type) =>
      browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
    await mouse('mousePressed');
    await mouse('mouseReleased');
  };
  const press = async (key, code, windowsVirtualKeyCode) => {
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode }, sessionId);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode }, sessionId);
  };

  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the dashboard', () => evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length > 0`));
  await evaluate(`document.querySelector('.rail-link[data-view="chat"]').click()`);
  await until('the direct chat in the list', () =>
    evaluate(`Boolean(document.querySelector('#conversation-list [data-conversation="dm-lead"]'))`),
  );
  await evaluate(`document.querySelector('#conversation-list [data-conversation="dm-lead"]').click()`);
  const note = () =>
    evaluate(`(() => {
      const note = document.getElementById('conversation-digest');
      const count = document.getElementById('chat-count').getBoundingClientRect();
      const box = note.getBoundingClientRect();
      return { hidden: note.hidden, visible: box.width > 0, text: note.textContent,
        beside: Math.abs(box.top - count.top) < 4 && box.right <= count.left, color: getComputedStyle(note).color,
        countColor: getComputedStyle(document.getElementById('chat-count')).color };
    })()`);
  const shown = await until('the digest note', async () => {
    const value = await note();
    return value.visible && value;
  });
  const at = await evaluate(
    `new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date('2026-12-11T14:00:00Z'))`,
  );
  assert.equal(shown.text, `3 updates held for ${at}`);
  assert.ok(shown.beside, 'the note sits on the line of the message count, before it');
  assert.equal(shown.color, shown.countColor, 'the note is as quiet as the message count');
  await shot('note');

  const dropdown = () =>
    evaluate(`(() => {
      const popover = document.getElementById('conversation-digest-list');
      const box = popover.getBoundingClientRect();
      const note = document.getElementById('conversation-digest').getBoundingClientRect();
      return { open: popover.matches(':popover-open'), expanded: document.getElementById('conversation-digest').getAttribute('aria-expanded'),
        belowNote: box.top >= note.bottom, inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        hint: document.getElementById('conversation-digest-hint').textContent,
        rows: [...popover.querySelectorAll('.reminder-row')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim()) };
    })()`);
  await click('#conversation-digest');
  const opened = await until('the dropdown to open', async () => {
    const value = await dropdown();
    return value.open && value.expanded === 'true' && value;
  });
  assert.ok(opened.belowNote && opened.inside, 'it opens under the note and inside the window');
  assert.equal(
    opened.hint,
    `The lead can include them in its reply if you write here; Mu posts any still held at ${at}.`,
  );
  assert.deepEqual(opened.rows, [
    'SOC2 export PR 54 is ready for your merge.',
    'SOC2 export PR 55 is ready for your merge. It fixes the date column.',
    'From this chat The nightly build is green.',
  ]);
  await shot('dropdown');
  await press('Escape', 'Escape', 27);
  await until('Escape to close it', async () => !(await dropdown()).open);

  await click('#conversation-digest');
  await until('the dropdown to open again', async () => (await dropdown()).open);
  await click('#conversation-digest-rows .reminder-where');
  await until('the room to open', () =>
    evaluate(`document.getElementById('chat-title').textContent === 'SOC2 export'`),
  );
  assert.equal((await dropdown()).open, false);
  assert.equal((await note()).hidden, true, 'a room shows no digest note');

  await evaluate(`document.querySelector('#conversation-list [data-conversation="dm-lead"]').click()`);
  await until('the note again', async () => (await note()).visible);
  await click('#message-input');
  await browser.send('Input.insertText', { text: 'Anything for me?' }, sessionId);
  await press('Enter', 'Enter', 13);
  const reply = await until('the lead reply to include the held results', () =>
    evaluate(
      `[...document.querySelectorAll('#messages .message-text, #messages [class*="message-body"]')].map((item) => item.innerText).find((text) => text.includes('PR 54 is ready for your merge')) ?? ''`,
    ),
  );
  await until('the held-results note to leave', async () => (await note()).hidden);
  assert.match(reply, /PR 55 is ready for your merge/);
  assert.match(reply, /nightly build is green/);
  assert.match(prompt, /PR 54 is ready for your merge/);
  assert.deepEqual(app.digestWindow.list(), []);
  await shot('folded');
});
