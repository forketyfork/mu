import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, initialState, message, settle } from './ui-fixture.mjs';

const KEY = 'mu:chat-viewed';

// Messages 3 to 5 are unread in the private chat: 4 has choices, 5 is plain.
const unreadChat = () => {
  const state = initialState();
  state.messages.push(
    message(3),
    { ...message(4), text: 'Start the change?', choices: ['Yes', 'Not yet'] },
    message(5),
  );
  return state;
};

const open = async (t) => {
  const ui = await fixture(t, { initial: unreadChat(), storage: { [KEY]: JSON.stringify({ 'dm-lead': 2 }) } });
  ui.click('.rail-link[data-view="chat"]');
  return ui;
};
const tinted = (ui) =>
  [...ui.$('#messages').querySelectorAll('.message.new .message-id')].map((item) => item.textContent);

test('clicking a message removes its tint and that of the new messages above it, and keeps the rest', async (t) => {
  const ui = await open(t);
  assert.deepEqual(tinted(ui), ['#3', '#4', '#5']);
  ui.$('#messages [data-message="3"] .message-text').click();
  assert.deepEqual(tinted(ui), ['#4', '#5']);
  ui.$('#messages [data-message="5"] .message-text').click();
  assert.deepEqual(tinted(ui), []);
});

test('pressing the full context button of a message reads it', async (t) => {
  const ui = await open(t);
  ui.window.fetch = async () => ({ ok: true, status: 202, json: async () => ({}) });
  ui.$('#messages [data-message="5"] button.message-context').click();
  assert.deepEqual(tinted(ui), []);
});

test('pressing a choice reads its message, though the click replaces the buttons', async (t) => {
  const ui = await open(t);
  ui.$('#messages [data-message="4"] .choice').click();
  await settle();
  assert.deepEqual(tinted(ui), ['#5']);
  assert.equal(ui.$('#messages [data-message="4"] .message-choices').textContent, 'You choseYes');
});

test('Reply in words reads the message too', async (t) => {
  const ui = await open(t);
  ui.$('#messages [data-message="4"] .choice-words').click();
  assert.deepEqual(tinted(ui), ['#5']);
});

test('a click moves no stored reading position', async (t) => {
  const ui = await open(t);
  const stored = ui.window.localStorage.getItem(KEY);
  assert.deepEqual(JSON.parse(stored), { 'dm-lead': 5 }, 'opening the chat read the conversation');
  ui.$('#messages [data-message="3"] .message-text').click();
  ui.$('#messages [data-message="4"] .choice-words').click();
  assert.equal(ui.window.localStorage.getItem(KEY), stored);
});

test('a message that arrives after the click is tinted', async (t) => {
  const ui = await open(t);
  ui.$('#messages [data-message="5"] .message-text').click();
  const next = unreadChat();
  next.messages.push(message(6));
  ui.update(next);
  assert.deepEqual(tinted(ui), ['#6']);
});

test('the clicked message stays read when the log is rebuilt', async (t) => {
  const ui = await open(t);
  ui.$('#messages [data-message="4"] .message-text').click();
  const next = unreadChat();
  next.messages.unshift(message(1));
  ui.update(next);
  await settle();
  assert.deepEqual(tinted(ui), ['#5']);
});
