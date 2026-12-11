import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, initialState, message, settle } from './ui-fixture.mjs';

function state() {
  const workspace = initialState();
  workspace.conversations.push(
    { id: 'room-b', name: 'Soc2 history', kind: 'room', members: ['user', 'lead'] },
    { id: 'dm-worker', kind: 'direct', members: ['user', 'worker'] },
  );
  workspace.agents.push({ ...workspace.agents[0], id: 'worker', role: 'worker' });
  workspace.messages = [
    { ...message(1), text: 'From its own chat' },
    { ...message(2), text: 'From room A', turnConversationId: 'room-a' },
    { ...message(3), text: 'From room B', turnConversationId: 'room-b' },
    { ...message(4), text: 'From a private chat', turnConversationId: 'dm-worker' },
    { ...message(5), text: 'From a room that is gone', turnConversationId: 'room-gone' },
    { ...message(6, 'room-a'), text: 'In the room itself', turnConversationId: 'room-b' },
    { ...message(7), from: 'worker', text: 'A worker in the private chat', turnConversationId: 'room-b' },
    { ...message(8, 'room-b'), text: 'In the opened room' },
    { ...message(9, 'room-b'), text: 'In the opened room, from another room', turnConversationId: 'room-a' },
  ];
  return workspace;
}

const labels = ($) =>
  [...$('#messages').querySelectorAll('.message')].map((row) => [
    row.dataset.message,
    row.querySelector('.message-stream')?.textContent ?? null,
  ]);

test('a lead message in the private chat names the room it came from; the others, those of workers included, name nothing', async (t) => {
  const { $ } = await fixture(t, { initial: state() });
  assert.deepEqual(labels($), [
    ['1', null],
    ['2', 'Review changes'],
    ['3', 'Soc2 history'],
    ['4', null],
    ['5', null],
    ['7', null],
  ]);
});

test('the label opens the room it names and shows no label there', async (t) => {
  const { $, click } = await fixture(t, { initial: state() });
  click('#messages [data-message="3"] .message-stream');
  await settle();
  assert.equal($('#chat-title').textContent, 'Soc2 history');
  assert.deepEqual(labels($), [
    ['8', null],
    ['9', null],
  ]);
});

test('a message that arrives later gets its label', async (t) => {
  const workspace = state();
  const { $, update } = await fixture(t, { initial: workspace });
  update({ ...workspace, messages: [...workspace.messages, { ...message(10), turnConversationId: 'room-b' }] });
  await settle();
  assert.equal($('#messages [data-message="10"] .message-stream').textContent, 'Soc2 history');
});
