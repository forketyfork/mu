import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, initialState, message, settle, snapshotOf } from './ui-fixture.mjs';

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

test('Ask again shows the answer to the request of the page, however far the clocks of the page and Mu are apart', async (t) => {
  const initial = workspace();
  // Mu's clock is far ahead of the page's, so every time the page could take is older than the failure.
  initial.contexts = [
    context(3, {
      agentId: 'lead',
      status: 'failed',
      requestedAt: '2099-01-01T00:00:00Z',
      error: '@lead was stopped before it finished.',
    }),
  ];
  const { $, window } = await fixture(t, { initial });
  const asked = answering(window, () => ({
    status: 409,
    body: { error: 'No agent can explain message #3 now: @lead is stopped.' },
  }));
  button($, 3).click();
  await settle();
  assert.equal(popover($).querySelector('.context-error').textContent, '@lead was stopped before it finished.');
  assert.equal(asked.length, 0, 'a failed context is shown as it is');
  popover($).querySelector('.context-again').click();
  await settle();
  assert.equal(asked.length, 1);
  assert.equal(
    popover($).querySelector('.context-error').textContent,
    'No agent can explain message #3 now: @lead is stopped.',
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

test('the popover is placed over its button again when a rebuilt chat moves the button', async (t) => {
  const initial = workspace();
  initial.messages[1].fullContext = { text: 'Kept.', agentId: 'worker', createdAt: '2026-12-08T10:00:20Z' };
  const { $, window, update } = await fixture(t, { initial });
  // JSDOM has no layout, so the buttons of the chat say where they are.
  let top = 300;
  const box = window.Element.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.matches('button.message-context')
      ? { top, bottom: top + 22, left: 774, right: 800, width: 26, height: 22, x: 774, y: top }
      : box.call(this);
  };
  button($, 2).click();
  await settle();
  assert.equal(popover($).style.top, '292px', 'over the button');
  top = 500;
  const renamed = structuredClone(initial);
  renamed.tasks[0].title = 'Review the changes';
  update(renamed);
  await settle();
  assert.equal(popover($).style.top, '492px', 'over the new button, though the context is the same');
});

test('a failed context is shown to a new page as it is, and Ask again from the keyboard keeps the focus in the popover', async (t) => {
  const initial = workspace();
  initial.contexts = [
    context(3, { agentId: 'lead', status: 'failed', error: '@lead was stopped before it finished.' }),
  ];
  const { $, window } = await fixture(t, { initial, hash: '#team-chat' });
  const asked = answering(window, (id) => ({
    status: 202,
    body: context(id, { agentId: 'lead', requestedAt: '2026-12-08T11:00:00Z' }),
  }));
  assert.equal(button($, 3).dataset.context, 'failed');
  button($, 3).focus();
  button($, 3).click();
  await settle();
  assert.deepEqual(asked, [], 'a failed context waits for the user to ask again');
  const again = popover($).querySelector('.context-again');
  again.focus();
  assert.equal(window.document.activeElement, again);
  again.click();
  await settle();
  assert.equal(asked.length, 1);
  assert.match(popover($).textContent, /@lead explains this message in a moment\./);
  assert.equal(window.document.activeElement, popover($).querySelector('[data-context-close]'), 'the focus stays');
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!shown($));
  assert.equal(window.document.activeElement, button($, 3), 'Escape gives the focus back');
});

test('a new snapshot settles what the page asked for, and keeps the contexts written while it was connected', async (t) => {
  const initial = workspace();
  const { $, window, update, send } = await fixture(t, { initial });
  let answer = { status: 202, body: context(2) };
  const asked = answering(window, () => answer);
  const written = workspace();
  written.contexts = [
    context(1, { status: 'ready', text: 'Sent by the stream.', completedAt: '2026-12-08T10:00:30Z' }),
  ];
  update(written);
  await settle();
  assert.equal(button($, 1).dataset.context, 'ready');
  button($, 2).click();
  await settle();
  assert.match(popover($).textContent, /@worker explains this message in a moment\./);

  // Mu restarted, and the context was written before this page connected again: the snapshot lists neither context.
  answer = { status: 200, body: context(2, { status: 'ready', text: 'Written meanwhile.' }) };
  send('snapshot', snapshotOf(workspace()));
  await settle();
  assert.equal(asked.length, 2, 'the open popover asks again');
  assert.equal(popover($).querySelector('.context-text').textContent.trim(), 'Written meanwhile.');
  assert.equal(button($, 2).dataset.context, 'ready');
  assert.equal(button($, 1).dataset.context, 'ready', 'a written context never changes, so the page keeps it');
});

test('a late answer to a request that a snapshot replaced does not undo the answer to the newer one', async (t) => {
  const { $, window, send } = await fixture(t, { initial: workspace() });
  // The page's requests for a context are answered when the test says, in any order.
  const answers = [];
  const fetch = window.fetch;
  window.fetch = async (path, options) => {
    if (!/^\/api\/messages\/\d+\/context$/.test(path)) return fetch(path, options);
    const { status, body } = await new Promise((resolve) => answers.push(resolve));
    return { ok: status < 400, status, json: async () => structuredClone(body) };
  };
  const text = () => popover($).querySelector('.context-text')?.textContent.trim();
  button($, 2).click();
  await settle();
  send('snapshot', snapshotOf(workspace()));
  await settle();
  assert.equal(answers.length, 2, 'the open popover asks again after the snapshot');
  answers[1]({ status: 200, body: context(2, { status: 'ready', text: 'Written meanwhile.' }) });
  await settle();
  assert.equal(text(), 'Written meanwhile.');
  answers[0]({ status: 202, body: context(2) });
  await settle();
  assert.equal(text(), 'Written meanwhile.', 'the first request answered late');
  assert.equal(button($, 2).dataset.context, 'ready');

  button($, 3).click();
  await settle();
  send('snapshot', snapshotOf(workspace()));
  await settle();
  assert.equal(answers.length, 4);
  answers[3]({ status: 202, body: context(3, { agentId: 'lead' }) });
  await settle();
  answers[2]({ status: 409, body: { error: 'No agent can explain message #3 now.' } });
  await settle();
  assert.match(popover($).textContent, /@lead explains this message in a moment\./, 'nor does a late refusal');
});

test('a popover taller than the room on either side of its button takes the larger side and never covers the button', async (t) => {
  const initial = workspace();
  initial.messages[1].fullContext = { text: 'Kept.', agentId: 'worker', createdAt: '2026-12-08T10:00:20Z' };
  const { $, window } = await fixture(t, { initial });
  // JSDOM has no layout: the button says where it is, and the popover how high it is, up to its maximum height.
  const box = window.Element.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.matches('button.message-context')
      ? { top: 300, bottom: 322, left: 774, right: 800, width: 26, height: 22, x: 774, y: 300 }
      : box.call(this);
  };
  let natural = 600;
  Object.defineProperty(popover($), 'offsetHeight', {
    get: () => Math.min(natural, parseFloat(popover($).style.maxHeight) || Infinity),
  });
  assert.equal(window.innerHeight, 768);
  button($, 2).click();
  await settle();
  // 280 pixels above the button, 426 below it.
  assert.deepEqual(
    [popover($).dataset.side, popover($).style.top, popover($).style.maxHeight],
    ['below', '330px', '426px'],
  );
  button($, 2).click();
  await settle();
  assert.ok(!shown($), 'the button that the popover leaves free closes it');

  natural = 200;
  button($, 2).click();
  await settle();
  assert.deepEqual([popover($).dataset.side, popover($).style.top, popover($).style.maxHeight], ['above', '92px', '']);
});

// JSDOM has no layout: the popover is small while the agent writes, and taller with the text.
function sizePopover(window) {
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.id !== 'context-popover') return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    const top = this.querySelector('.context-text') ? 100 : 300;
    return { top, bottom: 400, left: 200, right: 640, width: 440, height: 400 - top };
  };
}

const writing = () => {
  const state = workspace();
  state.contexts = [context(2, { status: 'running', startedAt: '2026-12-08T10:00:01Z' })];
  return state;
};
const written = () => {
  const state = workspace();
  state.contexts = [context(2, { status: 'ready', text: 'The import moved.', completedAt: '2026-12-08T10:00:20Z' })];
  return state;
};
const reveals = (animations) => animations.filter((animation) => animation.id === 'mu-reveal');

test('the note of the writing agent sweeps, and the text that replaces it opens the popover', async (t) => {
  const { $, window, update, animations } = await fixture(t, { initial: writing() });
  sizePopover(window);
  button($, 2).click();
  await settle();
  const note = popover($).querySelector('.context-writing');
  assert.match(note.textContent, /@worker is writing the full context of this message…/);
  assert.equal(reveals(animations).length, 0, 'opening the popover does not reveal it');

  update(written());
  await settle();
  assert.equal(popover($).querySelector('.context-writing'), null, 'the text replaces the note');
  const [reveal] = reveals(animations);
  assert.equal(reveals(animations).length, 1, 'the popover opens to the text');
  assert.equal(reveal.effect.target, popover($));
  assert.equal(reveal.frames[0].clipPath, 'inset(200px 0px 0px 0px round 12px)');
  const fade = animations.find((animation) => animation.id === 'mu-panel');
  assert.equal(fade.effect.target, popover($).querySelector('[data-context-body]'), 'the text fades in');

  // Closing ends the effect; a written context shown when the popover opens needs none.
  button($, 2).click();
  await settle();
  assert.equal(reveal.cancelled, true);
  button($, 2).click();
  await settle();
  assert.equal(reveals(animations).length, 1, 'a written context is shown without a transition');
});

test('a wish for less motion shows the text at once', async (t) => {
  const { $, window, update, animations } = await fixture(t, { initial: writing(), reduced: true });
  sizePopover(window);
  button($, 2).click();
  await settle();
  update(written());
  await settle();
  assert.equal(popover($).querySelector('.context-text').textContent.trim(), 'The import moved.');
  assert.equal(animations.length, 0);
});

test('switching to another message during the reveal ends its effects, and the other message is shown plain', async (t) => {
  const initial = writing();
  initial.messages[0].fullContext = { text: 'Kept.', agentId: 'worker', createdAt: '2026-12-08T10:00:20Z' };
  const { $, window, update, animations } = await fixture(t, { initial });
  sizePopover(window);
  button($, 2).click();
  await settle();
  update(written());
  await settle();
  const running = animations.filter((animation) => ['mu-reveal', 'mu-panel'].includes(animation.id));
  assert.equal(running.length, 2, 'the popover opens to the text and the text fades in');
  assert.ok(running.every((animation) => !animation.cancelled));

  button($, 1).click();
  await settle();
  assert.equal(popover($).querySelector('[data-context-title]').textContent, 'Full context of #1');
  assert.ok(
    running.every((animation) => animation.cancelled),
    'the effects of the first message end',
  );
  assert.equal(reveals(animations).length, 1, 'the second message is shown without a transition');
});
