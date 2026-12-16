import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { incomingMessage } from '../src/runner.mjs';
import { checkImage } from '../src/images.mjs';
import { filePlaceholder } from '../src/uploads.mjs';
import { pngImage } from './image-fixture.mjs';

// Agents receive a message in two ways: the API returns its record, and a managed agent's turn gets it in its prompt,
// which shows only some of its fields. So every field that a message can have is either shown in the prompt or left out
// here with the reason. A new field fails this test until it is given a value below and one of the two places.

// A value for each option of Store.addMessage, which the test learns by watching what it reads.
const META = {
  autoRouted: true,
  attachment: { type: 'html', title: 'Import chart', html: '<p>The chart.</p>' },
  images: [checkImage(pngImage(3, 2), 'Image 1')],
  files: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'review.pdf',
      bytes: 42,
      path: '/mu/data/uploads/2026-12-15/00000000-0000-4000-8000-000000000001',
    },
  ],
  choices: ['Ship it', 'Wait'],
  answers: 1,
  choice: 'Ship it',
  turnConversationId: 'dm-worker',
};

// How each field shown in the prompt appears there.
const SHOWN = {
  id: (message) => `#${message.id}`,
  from: (message) => `@${message.from}`,
  text: (message) => message.text,
  attachment: (message) => message.attachment.title,
  images: (message) => `Image 1 of 1: PNG, ${message.images[0].width}×${message.images[0].height}`,
  files: (message) => filePlaceholder(message.files[0], message.id, 1),
  choices: (message) => message.choices.join(' | '),
  fullContext: (message) => `@${message.fullContext.agentId} wrote for the user:\n${message.fullContext.text}`,
};

const LEFT_OUT = {
  conversationId: 'the prompt names the conversation of the turn once, for all of its messages',
  mentions: 'they are read from the text, which the prompt holds',
  autoRouted: 'it records how Mu routed a reply; the text holds the mentions that Mu added',
  answers: 'the text of a response quotes the question by its ID',
  choice: 'the clicked label is also written in the response text',
  turnConversationId: 'it names the session that explains the message, which only Mu uses',
  createdAt: 'a turn gets its messages in order, as they come',
};

test('every field of a message reaches the prompt of the turn that receives it, or is left out for a reason', (t) => {
  const store = new Store();
  t.after(() => store.close());
  store.createAgent({ id: 'worker', role: 'worker', adapter: 'claude', cwd: '/project', task: '' });
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: '/project', task: '' });
  store.createConversation({ id: 'room-a', kind: 'room', name: 'Room A', members: ['lead', 'worker'] });

  // The options that addMessage reads, whatever they are called; each needs a value above.
  const read = new Set();
  const watcher = new Proxy(
    {},
    {
      get: (_target, key) => {
        read.add(String(key));
        return undefined;
      },
    },
  );
  store.addMessage('watched', 'lead', 'A watched message.', 'room-a', watcher);
  assert.deepEqual([...read].sort(), Object.keys(META).sort(), 'give a new option of addMessage a value in META');

  const posted = store.addMessage('full', 'lead', '@worker The chart of the import.', 'room-a', META);
  store.requestContext(posted.id, 'lead');
  store.updateContext(posted.id, 'lead', { status: 'ready', text: 'It is about the import.', completedAt: 'now' });
  const [message] = store.inbox('worker').filter((item) => item.id === posted.id);
  const fields = Object.keys(message);
  for (const field of fields)
    assert.ok(field in SHOWN || field in LEFT_OUT, `decide whether a turn shows the field ${field} of a message`);
  for (const field of [...Object.keys(SHOWN), ...Object.keys(LEFT_OUT)])
    assert.ok(fields.includes(field), `the message has no field ${field}; give META a value that sets it`);

  const prompt = incomingMessage(message);
  for (const [field, shown] of Object.entries(SHOWN))
    assert.ok(prompt.includes(shown(message)), `the prompt shows the ${field} of the message:\n${prompt}`);
});
