import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, initialState, settle } from './ui-fixture.mjs';

const box = (ui) => /** @type {HTMLTextAreaElement} */ (ui.$('#message-input'));
const type = (ui, text) => {
  box(ui).value = text;
  box(ui).dispatchEvent(new ui.window.Event('input', { bubbles: true }));
};
const open = (ui, id) => ui.click(`#conversation-list [data-conversation="${id}"]`);
const marked = (ui) =>
  [...ui.window.document.querySelectorAll('#conversation-list .has-draft')].map((item) => item.dataset.conversation);
const reload = (t, ui, options = {}) => fixture(t, { session: ui.storedSession(), ...options });

test('a reload brings back the unsent text of the open conversation and of the others', async (t) => {
  const ui = await fixture(t);
  type(ui, 'For the lead');
  open(ui, 'room-a');
  type(ui, 'For the room\nsecond line');

  const next = await reload(t, ui);
  assert.deepEqual(marked(next).sort(), ['dm-lead', 'room-a']);
  assert.equal(box(next).value, 'For the lead');
  assert.equal(next.$('#send-message').disabled, false, 'the restored text can be sent');
  assert.match(next.$('#message-length').textContent, /^12 B/);
  open(next, 'room-a');
  assert.equal(box(next).value, 'For the room\nsecond line');
});

test('text that the page itself puts into the box is kept too', async (t) => {
  const ui = await fixture(t);
  ui.click('#mention-toggle');
  [...ui.window.document.querySelectorAll('#mention-menu .mention-option')].at(-1).click();
  assert.equal(box(ui).value, '@lead ');
  assert.equal(box(await reload(t, ui)).value, '@lead ');
});

test('an emptied or a sent draft does not come back, also when another conversation is open by then', async (t) => {
  /** @type {(response: any) => void} */
  let answer = () => {};
  const ui = await fixture(t, {
    route: (path, options) =>
      path === '/api/messages' && options?.method === 'POST'
        ? /** @type {any} */ (new Promise((resolve) => (answer = resolve)))
        : null,
  });
  type(ui, 'Typed and deleted');
  type(ui, '');
  open(ui, 'room-a');
  type(ui, 'Sent from the room');
  ui.click('#send-message');
  await settle();
  open(ui, 'dm-lead');
  assert.deepEqual(marked(ui), ['room-a'], 'the text stays until the message is posted');
  answer({ ok: true, status: 201, json: async () => ({ id: 3 }) });
  await settle();
  assert.deepEqual(marked(ui), []);
  assert.deepEqual(ui.storedSession(), {});

  const next = await reload(t, ui);
  assert.equal(box(next).value, '');
  open(next, 'room-a');
  assert.equal(box(next).value, '');
});

test('a message that was not posted keeps its text across a reload', async (t) => {
  const ui = await fixture(t, {
    route: (path, options) =>
      path === '/api/messages' && options?.method === 'POST'
        ? /** @type {any} */ ({ ok: false, status: 500, json: async () => ({ error: 'No' }) })
        : null,
  });
  type(ui, 'Try again');
  ui.click('#send-message');
  await settle();
  assert.match(ui.$('#chat-error').textContent, /Message not sent: No/);
  assert.equal(box(await reload(t, ui)).value, 'Try again');
});

test('text typed before the first conversation is known goes under the stored draft', async (t) => {
  const empty = { ...initialState(), conversations: [], messages: [], tasks: [] };
  const ui = await fixture(t, { initial: empty, session: { 'mu:draft:dm-lead': 'Stored' } });
  type(ui, 'Typed early');
  ui.update(initialState());
  assert.equal(box(ui).value, 'Stored\n\nTyped early');
  assert.equal(ui.storedSession()['mu:draft:dm-lead'], 'Stored\n\nTyped early');
});

test('a draft that the browser refuses to store is reported until it is stored, and stays in the page', async (t) => {
  const ui = await fixture(t);
  const storage = Object.getPrototypeOf(ui.window.sessionStorage);
  const { setItem } = storage;
  storage.setItem = () => {
    throw new Error('The quota has been exceeded.');
  };
  type(ui, 'Too much');
  assert.match(ui.$('#chat-error').textContent, /could not store this draft.*quota has been exceeded/);
  open(ui, 'room-a');
  open(ui, 'dm-lead');
  assert.equal(box(ui).value, 'Too much');

  type(ui, 'Still too much');
  assert.equal(ui.$('#chat-error').hidden, false);
  storage.setItem = setItem;
  type(ui, 'Less');
  assert.equal(ui.$('#chat-error').hidden, true, 'the text is stored again');
  assert.deepEqual(ui.storedSession(), { 'mu:draft:dm-lead': 'Less' });
});
