import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, initialState, message, settle } from './ui-fixture.mjs';

const workspace = () => {
  const state = initialState();
  state.agents.push({
    id: 'worker',
    role: 'worker',
    adapter: 'claude',
    status: 'idle',
    task: 'Build',
    cwd: '/project',
    createdAt: state.agents[0].createdAt,
  });
  state.messages = [message(1), { ...message(2), from: 'worker' }, { ...message(3), from: 'system' }];
  state.contexts = [];
  return state;
};

const context = (messageId, patch) => ({
  id: String(messageId),
  messageId,
  status: 'pending',
  agentId: 'worker',
  requestedAt: '2026-12-08T10:00:00Z',
  startedAt: null,
  completedAt: null,
  text: null,
  error: null,
  ...patch,
});

// Answers the dashboard's requests for a context with `answer`, and records them.
function answering(window, answer) {
  const asked = [];
  const fetch = window.fetch;
  window.fetch = async (path, options) => {
    const match = /^\/api\/messages\/(\d+)\/context$/.exec(path);
    if (!match) return fetch(path, options);
    asked.push({ id: Number(match[1]), method: options.method });
    const { status, body } = answer(Number(match[1]));
    return { ok: status < 400, status, json: async () => structuredClone(body) };
  };
  return asked;
}

const button = ($, id) => $(`#messages [data-message="${id}"] button.message-context`);
const popover = ($) => $('#context-popover');
const shown = ($) => popover($).dataset.popoverOpen !== undefined;

test('every message has a full context button, and pressing it asks for the context and shows its progress', async (t) => {
  const { $, window, update } = await fixture(t, { initial: workspace() });
  for (const id of [1, 2, 3]) {
    assert.ok(button($, id), `message #${id} has the button`);
    assert.equal(button($, id).getAttribute('aria-label'), `Full context of message #${id}`);
    assert.equal(button($, id).dataset.context, 'none');
  }
  const asked = answering(window, (id) => ({ status: 202, body: context(id) }));
  button($, 2).click();
  assert.ok(shown($), 'the popover opens at once');
  assert.equal(popover($).querySelector('[data-context-title]').textContent, 'Full context of #2');
  await settle();
  assert.deepEqual(asked, [{ id: 2, method: 'POST' }]);
  assert.equal(button($, 2).getAttribute('aria-expanded'), 'true');
  assert.equal(button($, 2).dataset.context, 'queued');
  assert.match(popover($).textContent, /@worker explains this message in a moment\./);

  // The agent is busy with a chat turn, then starts writing, then the stream brings the written context.
  const next = workspace();
  next.agents[1] = { ...next.agents[1], status: 'working', activeMessageId: 9, pid: 4242 };
  next.contexts = [context(2)];
  update(next);
  await settle();
  assert.match(popover($).textContent, /@worker explains this message when its current turn ends\./);
  next.agents[1] = { ...next.agents[1], status: 'idle', activeMessageId: null, pid: 4243 };
  next.contexts = [context(2, { status: 'running', startedAt: '2026-12-08T10:00:01Z' })];
  update(structuredClone(next));
  await settle();
  assert.equal(button($, 2).dataset.context, 'writing');
  assert.match(popover($).textContent, /@worker is writing the full context of this message…/);
  next.contexts = [
    context(2, {
      status: 'ready',
      text: 'It is about `task-a`: the review found **two** issues.',
      completedAt: '2026-12-08T10:00:20Z',
    }),
  ];
  update(structuredClone(next));
  await settle();
  assert.equal(button($, 2).dataset.context, 'ready');
  const text = popover($).querySelector('.context-text');
  assert.equal(text.querySelector('strong').textContent, 'two');
  assert.equal(text.querySelector('.task-ref').textContent, 'Review changes', 'references resolve as in the chat');
  assert.match(popover($).querySelector('.context-by').textContent, /Explained by @worker/);
  assert.equal(asked.length, 1, 'the stream, not the page, follows the request');
});

test('a written context is shown from the message without asking anyone, and the popover closes in three ways', async (t) => {
  const initial = workspace();
  initial.messages[1].fullContext = {
    text: 'The worker finished the import.',
    agentId: 'worker',
    createdAt: '2026-12-08T10:00:20Z',
  };
  // The chat is shown, so its buttons can take the focus.
  const { $, window } = await fixture(t, { initial, hash: '#team-chat' });
  const asked = answering(window, () => ({ status: 500, body: { error: 'not expected' } }));
  assert.equal(button($, 2).dataset.context, 'ready');
  button($, 2).click();
  await settle();
  assert.deepEqual(asked, []);
  assert.equal(popover($).querySelector('.context-text').textContent.trim(), 'The worker finished the import.');

  button($, 2).click();
  assert.ok(!shown($), 'its button closes it');
  assert.equal(button($, 2).getAttribute('aria-expanded'), 'false');
  button($, 2).click();
  popover($).querySelector('[data-context-close]').click();
  assert.ok(!shown($), 'the close button closes it');
  assert.equal(window.document.activeElement, button($, 2), 'the focus returns to the button');
  button($, 2).focus();
  button($, 2).click();
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!shown($), 'Escape closes it');
  assert.equal(window.document.activeElement, button($, 2));
  button($, 2).click();
  $('#message-input').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.ok(!shown($), 'a press elsewhere closes it');
});

test('a failed context says why and asks again on request; an old service is named', async (t) => {
  const initial = workspace();
  const { $, window, update } = await fixture(t, { initial });
  let answer = { status: 202, body: context(3, { agentId: 'lead' }) };
  const asked = answering(window, () => answer);
  button($, 3).click();
  await settle();
  const next = workspace();
  next.contexts = [context(3, { agentId: 'lead', status: 'failed', error: '@lead was stopped before it finished.' })];
  update(next);
  await settle();
  assert.equal(button($, 3).dataset.context, 'failed');
  assert.equal(popover($).querySelector('.context-error').textContent, '@lead was stopped before it finished.');

  answer = { status: 202, body: context(3, { agentId: 'lead', requestedAt: '2026-12-08T11:00:00Z' }) };
  popover($).querySelector('.context-again').click();
  await settle();
  assert.equal(asked.length, 2);
  assert.match(popover($).textContent, /@lead explains this message in a moment\./);

  answer = { status: 404, body: { error: 'Not found' } };
  button($, 1).click();
  await settle();
  assert.equal(popover($).querySelector('[data-context-title]').textContent, 'Full context of #1', 'it moved');
  assert.equal(button($, 3).getAttribute('aria-expanded'), 'false');
  assert.match(popover($).querySelector('.context-error').textContent, /does not explain messages yet.*restart/);
  answer = { status: 409, body: { error: 'No agent can explain message #1 now: @lead is stopped.' } };
  popover($).querySelector('.context-again').click();
  await settle();
  assert.equal(
    popover($).querySelector('.context-error').textContent,
    'No agent can explain message #1 now: @lead is stopped.',
  );
});

test('the popover follows its message when the chat is drawn again, and closes when the message is gone', async (t) => {
  const initial = workspace();
  initial.messages[1].fullContext = { text: 'Kept.', agentId: 'worker', createdAt: '2026-12-08T10:00:20Z' };
  const { $, update, click } = await fixture(t, { initial });
  button($, 2).click();
  await settle();
  const before = button($, 2);
  // A renamed task changes the references, which rebuilds the log with new buttons.
  const renamed = structuredClone(initial);
  renamed.tasks[0].title = 'Review the changes';
  update(renamed);
  await settle();
  assert.notEqual(button($, 2), before, 'the log was rebuilt');
  assert.ok(shown($));
  assert.equal(button($, 2).getAttribute('aria-expanded'), 'true');
  click('[data-conversation="room-a"]');
  await settle();
  assert.ok(!shown($), 'another conversation does not show the message');
});
