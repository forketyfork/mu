import test from 'node:test';
import assert from 'node:assert/strict';
import {
  changesBetween,
  createdAt,
  fixture,
  historyReply,
  initialState,
  message,
  settle,
  snapshotOf,
} from './ui-fixture.mjs';

const historyRequests = (ui) =>
  ui.requests.filter((request) => !request.stream).map((request) => decodeURIComponent(request.path));
const shownIds = (ui) => [...ui.$('#messages').querySelectorAll('.message')].map((row) => Number(row.dataset.message));
const unreadOf = (ui, name) =>
  [...ui.$('#conversation-list').querySelectorAll('.conversation-option')]
    .find((option) => option.textContent.includes(name))
    ?.querySelector('.unread-count')?.textContent ?? '';

test('the dashboard labels the user as You in messages and room membership', async (t) => {
  const initial = initialState();
  initial.messages[0] = { ...message(1), from: 'user' };
  const ui = await fixture(t, { initial });
  assert.equal(ui.$('#messages .message .message-sender').textContent, 'You');
  assert.equal(ui.$('#messages .message .message-avatar.user').textContent, 'Y');

  ui.click('.rail-link[data-view="chat"]');
  ui.click('[data-conversation="room-a"]');
  await settle();
  assert.equal(ui.$('#conversation-members').textContent, 'You · @lead');
});

test('the dashboard loads no whole state; it reads the history of a conversation only when it opens it', async (t) => {
  const ui = await fixture(t);
  assert.deepEqual(historyRequests(ui), ['/api/conversations/dm-lead/messages?limit=300']);
  assert.deepEqual(shownIds(ui), [1]);
  ui.click('.rail-link[data-view="chat"]');
  [...ui.$('#conversation-list').querySelectorAll('button')]
    .find((button) => button.textContent.includes('Review changes'))
    .click();
  assert.equal(ui.$('#messages').textContent, 'Loading messages…');
  await settle();
  assert.deepEqual(shownIds(ui), [2]);
  assert.deepEqual(historyRequests(ui), [
    '/api/conversations/dm-lead/messages?limit=300',
    '/api/conversations/room-a/messages?limit=300',
  ]);
});

test('the composer ticker distinguishes selected and other conversation turns', async (t) => {
  const ui = await fixture(t);
  const ticker = ui.$('#activity-ticker');
  assert.equal(ticker.hidden, true);

  const next = initialState();
  next.agents[0] = {
    ...next.agents[0],
    status: 'done',
    activeMessageId: 7,
    activeConversationId: 'dm-lead',
  };
  ui.update(next);
  assert.equal(ticker.hidden, false);
  assert.match(ticker.textContent, /^lead [a-z].*···$/);
  assert.equal(ticker.querySelector('.activity-dots').getAttribute('aria-hidden'), 'true');
  const label = ticker.textContent;
  ui.update(next);
  assert.equal(ticker.textContent, label, 'unrelated renders keep the verb steady');

  next.agents[0].activeConversationId = 'room-a';
  ui.update(next);
  assert.equal(ticker.hidden, false, 'a member turn in another conversation remains visible');
  assert.equal(ticker.textContent, 'lead busy in Review changes');
  assert.equal(ticker.querySelector('.activity-member-elsewhere') !== null, true);
  ui.click('[data-view="chat"]');
  ui.click('[data-conversation="room-a"]');
  assert.equal(ticker.hidden, false);
  assert.match(ticker.textContent, /^lead /);
  assert.equal(ticker.querySelector('.activity-member-elsewhere'), null);
});

test('the composer ticker shows visible busy destinations without naming private conversations', async (t) => {
  const ui = await fixture(t, { hash: '#team-chat' });
  ui.click('[data-conversation="room-a"]');

  const next = initialState();
  next.conversations[1] = {
    ...next.conversations[1],
    members: ['user', 'lead', 'dev', 'researcher', 'ops'],
  };
  next.conversations.push(
    { id: 'home', kind: 'room', name: 'Mu home', members: ['user', 'dev'] },
    { id: 'dm-researcher', kind: 'direct', members: ['user', 'researcher'] },
    { id: 'private', kind: 'room', name: 'Secret room', members: ['ops'] },
  );
  next.agents = [
    { ...next.agents[0], activeMessageId: 7, activeConversationId: 'room-a' },
    {
      id: 'dev',
      role: 'worker',
      adapter: 'manual',
      status: 'working',
      task: '',
      cwd: '/project',
      createdAt,
      activeMessageId: 8,
      activeConversationId: 'home',
    },
    {
      id: 'researcher',
      role: 'worker',
      adapter: 'manual',
      status: 'working',
      task: '',
      cwd: '/project',
      createdAt,
      activeMessageId: 9,
      activeConversationId: 'dm-researcher',
    },
    {
      id: 'ops',
      role: 'worker',
      adapter: 'manual',
      status: 'working',
      task: '',
      cwd: '/project',
      createdAt,
      activeMessageId: 10,
      activeConversationId: 'private',
    },
  ];
  ui.update(next);

  const ticker = ui.$('#activity-ticker');
  assert.equal(ticker.hidden, false);
  assert.match(
    ticker.textContent,
    /^lead [a-z].*··· dev busy in Mu home researcher busy in a direct chat ops busy elsewhere$/,
  );
  assert.equal(ticker.querySelectorAll('.activity-member-elsewhere').length, 3);
  assert.equal(ticker.textContent.includes('Secret room'), false);
});

test('ticker changes keep the open chat pinned when it was already at the bottom', async (t) => {
  const ui = await fixture(t, { hash: '#team-chat' });
  const messages = ui.$('#messages');
  Object.defineProperties(messages, {
    scrollHeight: { value: 1000, configurable: true },
    clientHeight: { value: 200, configurable: true },
  });
  messages.scrollTop = 800;
  const next = initialState();
  next.agents[0] = { ...next.agents[0], activeMessageId: 7, activeConversationId: 'dm-lead' };
  ui.update(next);
  assert.equal(ui.$('#activity-ticker').hidden, false);
  assert.equal(messages.scrollTop, messages.scrollHeight);

  messages.scrollTop = 800;
  next.agents[0] = {
    ...next.agents[0],
    status: 'error',
    activeMessageId: null,
    activeConversationId: null,
  };
  ui.update(next);
  assert.equal(ui.$('#activity-ticker').hidden, true);
  assert.equal(messages.scrollTop, messages.scrollHeight);
});

test('a new message is appended to the open chat, and neither the other rows nor the cards are drawn again', async (t) => {
  const ui = await fixture(t);
  ui.click('.rail-link[data-view="chat"]');
  const row = ui.$('#messages [data-message="1"]');
  const agentCard = ui.$('[data-agent="lead"]');
  const taskCard = ui.$('#task-list [data-task="task-a"]');
  const next = initialState();
  next.messages.push(message(3), message(4, 'room-a'));
  ui.update(next);
  assert.deepEqual(shownIds(ui), [1, 3]);
  assert.equal(ui.$('#messages [data-message="1"]'), row, 'the shown row stays');
  assert.equal(ui.$('[data-agent="lead"]'), agentCard);
  assert.equal(ui.$('#task-list [data-task="task-a"]'), taskCard);
  assert.equal(unreadOf(ui, 'Review changes'), '1', 'a message in a closed conversation counts as unread');

  next.agents[0].status = 'working';
  ui.update(next);
  assert.notEqual(ui.$('[data-agent="lead"]'), agentCard, 'the changed agent is drawn again');
  assert.equal(ui.$('#messages [data-message="1"]'), row, 'an agent change does not rebuild the chat');
  assert.equal(ui.$('#task-list [data-task="task-a"]'), taskCard);
});

test('a gap in the batch numbers replaces the stream, and the new snapshot repairs the page', async (t) => {
  const ui = await fixture(t);
  assert.equal(ui.streams.length, 1);
  ui.send('changes', {
    seq: 5,
    changes: [{ kind: 'agents', id: 'lead', value: { ...initialState().agents[0], status: 'error' } }],
  });
  assert.equal(ui.streams[0].readyState, 2, 'the stream with the gap is closed');
  assert.equal(ui.streams.length, 2);
  assert.equal(
    ui.$('[data-agent="lead"] .status-badge').textContent,
    'Ready',
    'the batch after the gap is not applied',
  );
  await settle();
  assert.equal(ui.$('[data-agent="lead"] .status-badge').textContent, 'Ready');
  assert.equal(ui.$('#page-error').hidden, true);
  const next = initialState();
  next.agents[0].status = 'working';
  ui.update(next);
  assert.equal(ui.$('[data-agent="lead"] .status-badge').textContent, 'Working', 'the new stream applies batches');
});

test('a batch with a kind of record the page does not know applies the rest and asks for a reload', async (t) => {
  const ui = await fixture(t);
  const next = initialState();
  next.agents[0].status = 'working';
  next.messages.push(message(3));
  const changes = changesBetween(initialState(), next);
  ui.serve(next);
  assert.equal(ui.$('#reload-notice').hidden, true);
  ui.send('changes', { seq: 1, changes: [{ kind: 'secrets', id: 'one', value: { id: 'one' } }, ...changes] });
  assert.equal(ui.$('[data-agent="lead"] .status-badge').textContent, 'Working');
  assert.deepEqual(shownIds(ui), [1, 3]);
  assert.equal(ui.$('#page-error').hidden, true);
  assert.equal(ui.$('#reload-notice').hidden, false);
  assert.match(ui.$('#reload-notice').textContent, /reload this page/i);

  ui.send('changes', { seq: 2, changes: [{ kind: 'messages', id: '4', value: message(4) }] });
  assert.deepEqual(shownIds(ui), [1, 3, 4]);
  assert.equal(ui.$('#reload-notice').hidden, false, 'the notice stays until the reload');
  assert.equal(ui.streams.length, 1, 'an unknown kind costs no new snapshot');
});

test('a batch that cannot be applied is repaired by one new snapshot when the next batch arrives', async (t) => {
  const ui = await fixture(t);
  const next = initialState();
  next.agents[0].status = 'working';
  next.messages.push(message(3));
  ui.serve(next);
  ui.send('changes', { seq: 1, changes: [...changesBetween(initialState(), next), null] });
  assert.match(ui.$('#page-error').textContent, /Could not read the workspace update/);
  assert.deepEqual(shownIds(ui), [1], 'nothing of the failed batch is applied');

  const later = structuredClone(next);
  later.messages.push(message(4));
  ui.serve(later);
  ui.send('changes', { seq: 2, changes: changesBetween(next, later) });
  await settle();
  assert.equal(ui.streams.length, 2, 'one new stream');
  assert.equal(ui.$('[data-agent="lead"] .status-badge').textContent, 'Working');
  assert.deepEqual(shownIds(ui), [1, 3, 4]);
  assert.equal(ui.$('#page-error').hidden, true);
  assert.equal(ui.$('#reload-notice').hidden, true);
});

test('an error while drawing an applied batch does not ask for a new snapshot', async (t) => {
  const ui = await fixture(t);
  const next = initialState();
  next.agents[0].status = 'working';
  const format = ui.window.Intl.DateTimeFormat;
  ui.window.Intl.DateTimeFormat = /** @type {any} */ (
    function () {
      throw new Error('Cannot draw');
    }
  );
  ui.push(next);
  ui.window.Intl.DateTimeFormat = format;
  assert.match(ui.$('#page-error').textContent, /Cannot draw/);
  next.messages.push(message(3));
  ui.push(next);
  await settle();
  assert.equal(ui.streams.length, 1);
  assert.deepEqual(shownIds(ui), [1, 3]);
});

test('a snapshot after a reconnect fetches the messages missed meanwhile, for the open chat and the unread counts', async (t) => {
  const ui = await fixture(t);
  ui.click('.rail-link[data-view="chat"]');
  const missed = initialState();
  missed.messages.push(message(3), message(4, 'room-a'), message(5, 'room-a'), message(6));
  // Mu restarted while the stream was down: the stream reconnects, names a batch of the old process, and gets a snapshot.
  ui.serve(missed);
  const requestsBefore = historyRequests(ui).length;
  ui.send('snapshot', snapshotOf(missed, 0));
  await settle();
  assert.deepEqual(historyRequests(ui).slice(requestsBefore).sort(), [
    '/api/conversations/dm-lead/messages?limit=1000&after=1',
    '/api/conversations/room-a/messages?limit=100&after=2',
  ]);
  assert.deepEqual(shownIds(ui), [1, 3, 6]);
  assert.equal(unreadOf(ui, 'Review changes'), '2');
});

test('a reference to a message older than the loaded page loads earlier pages and shows it', async (t) => {
  const initial = initialState();
  initial.messages = [
    ...Array.from({ length: 350 }, (_, index) => ({ ...message(index + 1, 'room-a'), text: `Room ${index + 1}` })),
    { ...message(351), text: 'See `#5`' },
  ];
  const ui = await fixture(t, { initial });
  ui.click('#messages .message-ref');
  await settle();
  const target = ui.$('#messages [data-message="5"]');
  assert.ok(target, 'the old message is shown');
  assert.ok(target.classList.contains('revealed'));
  assert.equal(ui.scrolls.at(-1).element, target);
  assert.deepEqual(shownIds(ui).length, 350, 'the history is contiguous from the first page down to the message');
  assert.deepEqual(
    historyRequests(ui).filter((path) => path.includes('room-a') || path.startsWith('/api/messages/')),
    [
      '/api/messages/5',
      '/api/conversations/room-a/messages?limit=300',
      '/api/conversations/room-a/messages?limit=300&before=51',
    ],
  );
});

test('a reference to a message ID beyond the newest one the dashboard knows stays literal', async (t) => {
  const initial = initialState();
  initial.messages.push({ ...message(3), text: 'Soon `#4`', createdAt });
  const ui = await fixture(t, { initial });
  assert.equal(ui.$('#messages .message-ref'), null);
});

// 600 unread messages in the private chat, the newest of which refers to one that neither the first page of unread
// messages nor the latest page of the history holds.
const longUnread = () => {
  const initial = initialState();
  initial.messages = Array.from({ length: 600 }, (_, index) => message(index + 1));
  initial.messages[599].text = 'See `#250`';
  return { initial, storage: { 'mu:chat-viewed': JSON.stringify({ 'dm-lead': 0 }) } };
};

const assertNoGap = async (ui) => {
  ui.click('.rail-link[data-view="chat"]');
  await settle();
  const ids = shownIds(ui);
  assert.equal(ids.at(-1), 600);
  assert.deepEqual(
    ids,
    Array.from({ length: ids.length }, (_, index) => ids[0] + index),
    'the shown messages are contiguous',
  );
  ui.click('#messages [data-message="600"] .message-ref');
  await settle();
  const target = ui.$('#messages [data-message="250"]');
  assert.ok(target?.classList.contains('revealed'), 'the reference shows its message');
  assert.equal(ui.scrolls.at(-1).element, target);
  assert.equal(ui.$('#toast').hidden, true);
};

test('a history that loads between two pages of unread messages leaves no gap', async (t) => {
  const { initial, storage } = longUnread();
  // The user's own message does not count as unread, so the first page falls one short and a second one is read.
  initial.messages[49].from = 'user';
  await assertNoGap(await fixture(t, { initial, storage }));
});

test('a history that loads before the first page of unread messages leaves no gap', async (t) => {
  const { initial, storage } = longUnread();
  const firstPage = Promise.withResolvers();
  const ui = await fixture(t, {
    initial,
    storage,
    route: (path) =>
      path.endsWith('messages?limit=100&after=0')
        ? /** @type {any} */ (firstPage.promise.then(() => historyReply(initial, path)))
        : null,
  });
  // The Workspace is still shown: opening the chat would read the messages, and with none unread the reads never stop early.
  assert.equal(shownIds(ui)[0], 301, 'the latest page arrived first');
  firstPage.resolve();
  await settle();
  await assertNoGap(ui);
});

test('a conversation that is not open is read only until its unread count reaches the limit of its label', async (t) => {
  const initial = initialState();
  for (let id = 3; id <= 252; id += 1) initial.messages.push(message(id, 'room-a'));
  const ui = await fixture(t, {
    initial,
    storage: { 'mu:chat-viewed': JSON.stringify({ 'dm-lead': 1, 'room-a': 2 }) },
  });
  assert.deepEqual(
    historyRequests(ui).filter((path) => path.includes('room-a')),
    ['/api/conversations/room-a/messages?limit=100&after=2'],
  );
  assert.equal(unreadOf(ui, 'Review changes'), '99+');
});

test('a reference whose message is still missing after the history loaded says so', async (t) => {
  const initial = initialState();
  initial.messages = [message(1), { ...message(3), text: 'See `#2`' }];
  const ui = await fixture(t, {
    initial,
    route: (path) =>
      path === '/api/messages/2' ? /** @type {any} */ ({ ok: true, status: 200, json: async () => message(2) }) : null,
  });
  ui.click('#messages .message-ref');
  await settle();
  assert.equal(ui.$('#toast').hidden, false);
  assert.match(ui.$('#toast').textContent, /^Message #2 is missing/);
});

// Holds the answer to one history request until the test releases it.
const heldRequest = (query, answer) => {
  const gate = Promise.withResolvers();
  return {
    release: gate.resolve,
    route: (path) => (path.endsWith(query) ? /** @type {any} */ (gate.promise.then(() => answer(path))) : null),
  };
};

const assertRevealed = (ui, id) => {
  assert.ok(ui.$(`#messages [data-message="${id}"]`)?.classList.contains('revealed'), `message ${id} is revealed`);
  assert.equal(ui.$('#toast').hidden, true, ui.$('#toast').textContent);
};

test('a reference to an unread message that is still being read waits for it', async (t) => {
  const { initial, storage } = longUnread();
  initial.messages[49].from = 'user';
  const rest = heldRequest('messages?limit=1000&after=200', (path) => historyReply(initial, path));
  const ui = await fixture(t, { initial, storage, route: rest.route });
  ui.click('.rail-link[data-view="chat"]');
  ui.click('#messages [data-message="600"] .message-ref');
  await settle();
  assert.equal(ui.$('#toast').hidden, true, ui.$('#toast').textContent);
  rest.release();
  await settle();
  assertRevealed(ui, 250);
});

for (const [outcome, answer] of /** @type {[string, (full: any, path: string) => any][]} */ ([
  ['arrives', historyReply],
  ['fails, and the history is loaded again', () => Promise.reject(new Error('Connection lost'))],
]))
  test(`a reference to a message missed during a reconnect waits until its read ${outcome}`, async (t) => {
    const initial = initialState();
    initial.messages[0].text = 'See `#3`';
    const missed = structuredClone(initial);
    missed.messages.push(message(3), message(4));
    // A change of the known agents draws the shown messages again, which turns the text into a reference.
    missed.agents.push({ ...missed.agents[0], id: 'dev', role: 'worker' });
    const read = heldRequest('dm-lead/messages?limit=1000&after=1', (path) => answer(missed, path));
    const ui = await fixture(t, { initial, route: read.route });
    ui.click('.rail-link[data-view="chat"]');
    ui.serve(missed);
    ui.send('snapshot', snapshotOf(missed, 0));
    ui.click('#messages [data-message="1"] .message-ref');
    await settle();
    assert.equal(ui.$('#toast').hidden, true, ui.$('#toast').textContent);
    read.release();
    await settle();
    assertRevealed(ui, 3);
    assert.deepEqual(shownIds(ui), [1, 3, 4]);
  });
