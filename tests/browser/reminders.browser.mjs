// A check of the reminders in a real browser: the note in the header of the open conversation and its dropdown (open,
// close with Escape or a click outside, remove), the list on the overview (edit, remove), and that a reminder leaves
// both once it is posted. It starts a throwaway Mu app with a fake chat and a fake clock and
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

test('reminders show in the header dropdown and the overview list, where they are edited and removed', async (t) => {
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
  const remind = (at, text, recurrence) =>
    call(
      'POST',
      '/api/reminders',
      { at, conversationId: 'work', agentId: 'worker', text, ...(recurrence ? { recurrence } : {}) },
      lead,
    );
  await remind('2026-12-07 20:40 Europe/Berlin', 'Publish the update.', 'daily');
  const second = await remind('2026-12-08T09:00+01:00', 'Check the release notes.\nThen tell the user.');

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
  const type = (text) => browser.send('Input.insertText', { text }, sessionId);
  const pending = () =>
    app.reminders.list().map((reminder) => [reminder.due, reminder.text, reminder.recurrence ?? null]);

  await browser.send('Page.navigate', { url: `http://127.0.0.1:${port}/?token=${app.identity.token}` }, sessionId);
  await until('the dashboard', () => evaluate(`document.querySelectorAll('#agent-grid [data-agent]').length > 0`));

  // The overview lists every pending reminder, with its conversation and agent.
  const listed = await until('the list on the overview', async () => {
    const rows = await evaluate(
      `[...document.querySelectorAll('#reminder-list .reminder-row')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim())`,
    );
    return rows.length === 2 && rows;
  });
  assert.match(
    listed[0],
    /^2026-12-07 20:40 Europe\/Berlin \(UTC\+01:00\) Work · for @worker · repeats daily Publish the update\./,
  );
  assert.match(
    listed[1],
    /^2026-12-08 09:00 \+01:00 Work · for @worker Check the release notes\. Then tell the user\./,
  );
  await shot('overview');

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
      return { hidden: note.hidden, visible: box.width > 0, text: note.textContent, tag: note.tagName,
        beside: Math.abs(box.top - count.top) < 4 && box.right <= count.left, color: getComputedStyle(note).color,
        countColor: getComputedStyle(document.getElementById('chat-count')).color };
    })()`);
  const shown = await until('the reminder note', async () => {
    const value = await note();
    return value.visible && value;
  });
  assert.equal(shown.tag, 'BUTTON');
  assert.equal(shown.text, '2 reminders, next 2026-12-07 20:40 Europe/Berlin (UTC+01:00)');
  assert.ok(shown.beside, 'the note sits on the line of the message count, before it');
  assert.equal(shown.color, shown.countColor, 'the note is as quiet as the message count');

  // The dropdown is a real popover: it opens on a click and closes with Escape or a click outside.
  const dropdown = () =>
    evaluate(`(() => {
      const popover = document.getElementById('conversation-reminder-list');
      const box = popover.getBoundingClientRect();
      const note = document.getElementById('conversation-reminders').getBoundingClientRect();
      return { open: popover.matches(':popover-open'), expanded: document.getElementById('conversation-reminders').getAttribute('aria-expanded'),
        belowNote: box.top >= note.bottom, inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        rows: [...popover.querySelectorAll('.reminder-row')].map((row) => row.innerText.replace(/\\s+/g, ' ').trim()) };
    })()`);
  assert.equal((await dropdown()).open, false);
  await click('#conversation-reminders');
  const opened = await until('the dropdown to open', async () => {
    const value = await dropdown();
    return value.open && value.expanded === 'true' && value;
  });
  assert.equal(opened.expanded, 'true');
  assert.ok(opened.belowNote && opened.inside, 'it opens under the note and inside the window');
  assert.deepEqual(opened.rows, [
    '2026-12-07 20:40 Europe/Berlin (UTC+01:00) for @worker · repeats daily Publish the update. Remove',
    '2026-12-08 09:00 +01:00 for @worker Check the release notes. Then tell the user. Remove',
  ]);
  await shot('dropdown');
  await press('Escape', 'Escape', 27);
  await until('Escape to close it', async () => {
    const value = await dropdown();
    return !value.open && value.expanded === 'false';
  });
  await click('#conversation-reminders');
  await until('the dropdown to open again', async () => (await dropdown()).open);
  await click('#chat-count');
  await until('a click outside to close it', async () => !(await dropdown()).open);

  // Removing asks first; the safe answer has the focus.
  await click('#conversation-reminders');
  await until('the dropdown to open once more', async () => (await dropdown()).open);
  const secondRemove = `#conversation-reminder-rows [data-reminder="${second.id}"] [data-action="remove"]`;
  await click(secondRemove);
  assert.equal(await evaluate('document.activeElement.dataset.confirm'), 'keep');
  await shot('confirm');
  await press('Escape', 'Escape', 27);
  assert.equal(
    (await dropdown()).open,
    true,
    'Escape answers the question first, and does not close the dropdown behind it',
  );
  assert.equal(
    await evaluate('document.activeElement.dataset.action'),
    'remove',
    'the focus returns to the Remove button, inside the dropdown',
  );
  assert.deepEqual(pending().length, 2, 'keeping removes nothing');
  await click(secondRemove);
  await click(`#conversation-reminder-rows [data-reminder="${second.id}"] [data-confirm="remove"]`);
  await until('the reminder to be removed', () => pending().length === 1);
  assert.deepEqual(pending(), [['2026-12-07 20:40 Europe/Berlin (UTC+01:00)', 'Publish the update.', 'daily']]);
  await until('the dropdown to show one reminder', async () => (await dropdown()).rows.length === 1);
  await press('Escape', 'Escape', 27);
  await until('Escape to close it', async () => !(await dropdown()).open);
  assert.equal(
    (await note()).text,
    'Reminder 2026-12-07 20:40 Europe/Berlin (UTC+01:00)',
    'the note follows the removal',
  );

  // Editing happens in the overview list.
  await evaluate(`document.querySelector('.rail-link[data-view="workspace"]').click()`);
  const edit = '#reminder-list [data-action="edit"]';
  await until('the edit button', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(edit)}))`));
  await click(edit);
  assert.equal(await evaluate('document.activeElement.name'), 'at', 'the time has the focus');
  const repeat = '#reminder-list .reminder-form .picker-trigger[aria-label="Repeat"]';
  await click(repeat);
  await press('ArrowDown', 'ArrowDown', 40);
  await press('Enter', 'Enter', 13);
  assert.equal(
    await evaluate('document.querySelector(\'#reminder-list select[name="recurrence"]\').value'),
    'weekdays',
  );
  await click('#reminder-list input[name="at"]');
  await evaluate('document.activeElement.select()');
  await type('2026-12-07 21:15 Europe/Berlin');
  await click('#reminder-list textarea[name="text"]');
  await evaluate(`document.activeElement.select()`);
  await type('Publish the update, then close the issue.');
  await shot('editing');
  await click('#reminder-list .reminder-save');
  await until('the edit to be saved', () => evaluate(`document.querySelector('#reminder-list form') === null`));
  assert.deepEqual(pending(), [
    ['2026-12-07 21:15 Europe/Berlin (UTC+01:00)', 'Publish the update, then close the issue.', 'weekdays'],
  ]);
  assert.match(
    await evaluate(`document.querySelector('#reminder-list .reminder-meta').textContent`),
    /repeats on weekdays/,
  );

  // A refused edit stays in the form and says why.
  await click(edit);
  await evaluate(`document.activeElement.select()`);
  await type('2026-12-07 11:00 Europe/Berlin');
  await click('#reminder-list .reminder-save');
  const refused = await until('the error', () =>
    evaluate(`document.querySelector('#reminder-list .reminder-error:not([hidden])')?.textContent ?? ''`),
  );
  assert.match(refused, /has already passed/);
  assert.equal(pending().length, 1);
  await shot('error');
  await click('#reminder-list form .reminder-actions [type="button"]');
  await until('the form to close', () => evaluate(`document.querySelector('#reminder-list form') === null`));

  now = Date.parse('2026-12-07T20:15:00Z');
  await app.reminders.deliverDue();
  await until('the next weekday occurrence', () => app.reminders.list()[0]?.dueAt === '2026-12-08T20:15:00.000Z');
  await until(
    'the note to show the next weekday occurrence',
    async () => (await note()).text === 'Reminder 2026-12-08 21:15 Europe/Berlin (UTC+01:00)',
  );
  assert.equal(await evaluate(`document.getElementById('reminders-section').hidden`), false);
  const posted = await until('the posted reminder', () =>
    evaluate(
      `[...document.querySelectorAll('#messages .message-text, #messages [class*="message-body"]')].map((item) => item.textContent).find((text) => text.includes('close the issue')) ?? ''`,
    ),
  );
  assert.match(posted, /Publish the update, then close the issue\./);
  await shot('posted');

  await click('#reminder-list [data-action="remove"]');
  await click('#reminder-list [data-confirm="remove"]');
  await until('the series to be cancelled', () => app.reminders.list().length === 0);
  await until('the note to leave after cancellation', async () => (await note()).hidden);
  await until('the list to empty after cancellation', () =>
    evaluate(`document.getElementById('reminders-section').hidden`),
  );
});
