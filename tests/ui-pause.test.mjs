import test from 'node:test';
import assert from 'node:assert/strict';
import { createdAt, fixture } from './ui-fixture.mjs';

const agent = (id, extra = {}) => ({
  id,
  role: id === 'lead' ? 'lead' : 'worker',
  adapter: 'claude',
  status: 'idle',
  task: '',
  cwd: '/project',
  createdAt,
  ...extra,
});
const state = (agents) => ({
  agents,
  tasks: [],
  conversations: [{ id: 'common', name: 'Common', kind: 'common', members: ['user', ...agents.map((a) => a.id)] }],
  messages: [],
  transport: { connected: true },
  adapters: ['claude'],
});
const paused = { at: createdAt, by: 'user' };

test('cards and the top bar pause and continue agents, and a paused card says so', async (t) => {
  const route = (path) =>
    path === '/api/pause'
      ? Response.json({ paused: ['worker'] })
      : path === '/api/continue'
        ? Response.json({ continued: ['held'] })
        : null;
  const ui = await fixture(t, {
    initial: state([agent('lead'), agent('worker', { status: 'working' }), agent('held', { paused })]),
    route,
  });
  const { $ } = ui;
  const actions = (id) => [...ui.window.document.querySelectorAll(`[data-agent="${id}"] .agent-actions button`)];
  const posted = () =>
    ui.requests
      .filter(({ path }) => ['/api/pause', '/api/continue'].includes(path))
      .map(({ path, options }) => [path, JSON.parse(options.body)]);

  assert.deepEqual(
    actions('worker').map((button) => button.dataset.action),
    ['mention', 'pause', 'stop'],
  );
  assert.deepEqual(
    actions('held').map((button) => button.dataset.action),
    ['mention', 'continue', 'stop'],
  );
  assert.equal($('[data-agent="held"] .paused-note').textContent, 'Paused');
  assert.equal($('[data-agent="worker"] .paused-note'), null);
  assert.equal($('#pause-all').hidden, false);
  assert.equal($('#continue-all').hidden, false);
  const continueAll = () => {
    const button = $('#continue-all');
    return [$('#continue-count').textContent, button.getAttribute('aria-label'), button.title.split('. ')[0]];
  };
  assert.deepEqual(continueAll(), ['1', 'Continue 1 paused agent', 'Continue 1 paused agent']);
  const description = 'Each paused turn goes on where it stopped, then the queued messages run';
  assert.equal($('#continue-all').getAttribute('aria-description'), description, 'the count is only in the name');
  assert.equal($('#continue-all').title, `Continue 1 paused agent. ${description}`);

  actions('worker')[1].click();
  await ui.settle();
  actions('held')[1].click();
  await ui.settle();
  $('#pause-all').click();
  await ui.settle();
  $('#continue-all').click();
  await ui.settle();
  assert.deepEqual(posted(), [
    ['/api/pause', { agents: ['worker'] }],
    ['/api/continue', { agents: ['held'] }],
    ['/api/pause', { all: true }],
    ['/api/continue', { all: true }],
  ]);
  assert.equal($('#page-error').hidden, true, $('#page-error').textContent);

  ui.push(state([agent('lead', { paused }), agent('worker', { paused }), agent('held', { paused })]));
  await ui.settle();
  assert.equal($('#pause-all').hidden, true, 'nobody is left to pause');
  assert.deepEqual(continueAll(), ['3', 'Continue all 3 paused agents', 'Continue all 3 paused agents']);
  ui.push(state([agent('lead'), agent('worker', { status: 'stopped' }), agent('held')]));
  await ui.settle();
  assert.equal($('#continue-all').hidden, true, 'nobody is paused');
  assert.equal($('#pause-all').hidden, false);

  // The card redraws with Continue in place of Pause; the keyboard focus moves along.
  const button = (id, action) => $(`[data-agent="${id}"] [data-action="${action}"]`);
  button('held', 'pause').focus();
  button('held', 'pause').click();
  ui.push(state([agent('lead'), agent('worker', { status: 'stopped' }), agent('held', { paused })]));
  await ui.settle();
  assert.equal(ui.window.document.activeElement, button('held', 'continue'));
  button('held', 'continue').click();
  ui.push(state([agent('lead'), agent('worker', { status: 'stopped' }), agent('held')]));
  await ui.settle();
  assert.equal(ui.window.document.activeElement, button('held', 'pause'));
});
