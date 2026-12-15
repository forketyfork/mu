import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, initialState, message, settle, createdAt } from './ui-fixture.mjs';

const layout = { 'mu:layout': 'reimagined' };

test('a delayed media query notification leaves a newly opened conversation list usable', async (t) => {
  const ui = await fixture(t, { hash: '#team-chat' });
  const width = ui.window.matchMedia('(width >= 1100px)');
  width.matches = false;
  ui.click('#layout-switch');
  ui.click('#conversation-browser summary');
  assert.equal(ui.$('#conversation-browser').open, true);
  width.dispatchEvent(new ui.window.Event('change'));
  assert.equal(ui.$('#conversation-browser').open, true);
  ui.click('[data-conversation="room-a"]');
  assert.equal(ui.$('#chat-title').textContent, 'Review changes');
  assert.equal(ui.$('#conversation-browser').open, false);
});
const input = (ui, selector, value) => {
  const field = ui.$(selector);
  field.value = value;
  field.dispatchEvent(new ui.window.Event('input', { bubbles: true }));
};
const press = (ui, element, key, options = {}) => {
  const event = new ui.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  element.dispatchEvent(event);
  return event.defaultPrevented;
};

test('the layout switch moves one conversation list, preserving drafts and the live stream across tabs', async (t) => {
  const ui = await fixture(t, { hash: '#team-chat' });
  const list = ui.$('#conversation-list');
  assert.equal(ui.$('#layout-switch').getAttribute('aria-checked'), 'false');
  assert.equal(list.parentElement.id, 'conversation-browser');
  input(ui, '#message-input', 'First line\nSecond line');
  ui.click('#layout-switch');
  assert.equal(ui.$('#side-chats nav'), list);
  assert.equal(ui.stored()['mu:layout'], 'reimagined');
  ui.click('[data-conversation="room-a"]');
  assert.equal(ui.$('#message-input').value, '');
  assert.ok(ui.$('[data-conversation="dm-lead"].has-draft'));
  ui.otherTab('mu:layout', 'classic');
  assert.equal(ui.$('#conversation-browser nav'), list);
  assert.equal(ui.$('#chat-index').hidden, true);
  ui.click('[data-conversation="dm-lead"]');
  assert.equal(ui.$('#message-input').value, 'First line\nSecond line');
  assert.equal(ui.streams.length, 1);
  assert.equal(
    ui.requests.some((r) => r.options?.method === 'POST'),
    false,
  );
});

test('today follows changes to decisions, verification and unread messages without reading chat', async (t) => {
  const state = initialState();
  const ui = await fixture(t, { storage: layout });
  assert.ok(ui.$('#day-unread').disabled);
  state.messages.push(message(3, 'room-a'));
  state.tasks[0].status = 'ready';
  state.waiting = [{ id: 'wait-1', text: 'Release now?', taskId: 'task-a', createdAt }];
  ui.update(state);
  for (const id of ['waiting', 'ready', 'unread']) {
    assert.equal(ui.$('#day-' + id + ' strong').textContent, '1');
    assert.equal(ui.$('#day-' + id).disabled, false);
  }
  ui.click('#day-ready');
  assert.equal(ui.$('[data-task-filter="ready"]').getAttribute('aria-pressed'), 'true');
  assert.equal(ui.$('#workspace').dataset.show, 'tasks');
  ui.click('#day-waiting');
  assert.equal(ui.$('#workspace').dataset.show, 'personal');
  ui.click('.waiting-task');
  assert.equal(ui.$('#workspace').dataset.show, 'tasks');
  assert.ok(ui.$('.task-card.revealed'));
  ui.click('#day-unread');
  await settle();
  assert.equal(ui.$('#team-chat').hidden, false);
  assert.ok(ui.$('.message.new[data-message="3"]'));
  assert.equal(ui.$('#day-unread').disabled, true);
  ui.click('[data-view="workspace"]');
  state.waiting = [];
  state.tasks[0].status = 'active';
  ui.update(state);
  assert.equal(ui.$('#day-waiting').disabled, true);
  assert.equal(ui.$('#day-ready').disabled, true);
});

test('the index stays with the selected conversation and searches files and choices without changing the log', async (t) => {
  const state = initialState();
  state.messages.push(
    { ...message(3, 'room-a'), from: 'user', files: [{ name: '<notes>.txt', bytes: 10 }] },
    { ...message(4, 'room-a'), text: 'Publish?', choices: ['Yes', 'No'] },
  );
  const ui = await fixture(t, { initial: state, storage: layout });
  ui.click('#side-chats [data-conversation="room-a"]');
  await settle();
  assert.equal(ui.$('#team-chat').hidden, false);
  const original = ui.$('#messages [data-message="3"]');
  assert.ok(ui.$('#chat-links').textContent.includes('Review changes'));
  ui.click('[data-index="files"]');
  assert.equal(ui.$('.index-entry').dataset.entry, '3');
  assert.equal(ui.$('#index-list notes'), null);
  input(ui, '#index-search', 'NOTES');
  assert.ok(ui.$('.index-entry').textContent.includes('<notes>.txt'));
  ui.click('.index-entry');
  await settle();
  assert.ok(original.classList.contains('revealed'));
  input(ui, '#index-search', '');
  ui.click('[data-index="choices"]');
  assert.equal(ui.$('.index-entry').dataset.entry, '4');
  state.messages.push({ ...message(5, 'room-a'), text: 'Shall we wait?', choices: ['Wait', 'Continue'] });
  ui.update(state);
  assert.equal(ui.$('.index-entry').dataset.entry, '5');
  assert.equal(ui.$('#messages [data-message="3"]'), original);
  ui.click('[data-index="mine"]');
  assert.equal(ui.$('.index-entry').dataset.entry, '3');
  ui.click('[data-conversation="dm-lead"]');
  await settle();
  assert.equal(ui.$('.index-entry').dataset.entry, '1');
  assert.equal(ui.$('#chat-links').childElementCount, 0);
});

test('Jump to follows keyboard selection across updates, reveals work and leaves modal forms alone', async (t) => {
  const state = initialState();
  const ui = await fixture(t, { initial: state, storage: layout });
  const dialog = ui.$('#jump-dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const query = ui.$('#jump-query');
  ui.$('#agent-dialog').open = true;
  assert.equal(press(ui, ui.$('#agent-id'), 'k', { ctrlKey: true }), false);
  ui.$('#agent-dialog').open = false;
  assert.equal(press(ui, ui.window.document, 'k', { ctrlKey: true }), true);
  assert.equal(ui.window.document.activeElement, query);
  input(ui, '#jump-query', 'unmatched');
  assert.equal(ui.$('#jump-empty').hidden, false);
  input(ui, '#jump-query', 'review changes');
  assert.equal(ui.$('#jump-results').childElementCount, 2);
  press(ui, query, 'ArrowDown');
  state.waiting = [{ id: 'wait-1', text: 'Review changes now?', createdAt }];
  ui.update(state);
  assert.equal(ui.$('.jump-option[aria-selected="true"] small').textContent, 'Task');
  press(ui, query, 'Enter');
  assert.equal(dialog.open, false);
  assert.ok(ui.$('.task-card.revealed'));
  ui.click('#jump-trigger');
  input(ui, '#jump-query', 'Review changes now');
  ui.click('.jump-option');
  assert.equal(ui.window.document.activeElement, ui.$('.waiting-card'));
  ui.click('#jump-trigger');
  input(ui, '#jump-query', '@lead');
  press(ui, query, 'Enter');
  assert.equal(ui.window.document.activeElement, ui.$('#message-input'));
});
