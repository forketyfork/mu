import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Chat } from '../src/chat.mjs';
import { createReminders, transportIdOf } from '../src/reminders.mjs';
import { brokerSkip, startBroker } from './broker.mjs';

test(
  'a reminder goes through a real IRC broker as one message under its own transport ID',
  { skip: brokerSkip },
  async (t) => {
    const port = await startBroker(t);
    const store = new Store();
    for (const id of ['lead', 'worker'])
      store.createAgent({
        id,
        role: id === 'lead' ? 'lead' : 'worker',
        adapter: 'manual',
        cwd: process.cwd(),
        task: '',
      });
    store.createConversation({
      id: 'work',
      kind: 'room',
      name: 'Work',
      members: ['lead', 'worker'],
      createdBy: 'lead',
    });
    const chat = new Chat({
      port,
      onMessage: (...args) => store.addMessage(...args),
      getConversation: (id) => store.conversation(id),
      getConversations: () => store.conversations(),
    });
    let now = Date.parse('2026-12-07T12:00:00Z');
    const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
    const reminders = createReminders({ store, chat, clock });
    t.after(async () => {
      chat.close();
      await reminders.stop();
      store.close();
    });
    const reminder = reminders.create(
      { at: '2026-12-07T13:00Z', conversationId: 'work', agentId: 'worker', text: 'Publish the update.' },
      'lead',
    );
    await reminders.start();
    await chat.start();
    await reminders.settled();
    assert.deepEqual(store.messages(10, 'work'), [], 'nothing is due yet');

    now = Date.parse('2026-12-07T13:00:00Z');
    await reminders.deliverDue();
    const [message, ...more] = store.messages(10, 'work');
    assert.deepEqual(more, []);
    assert.equal(message.from, 'system');
    assert.match(message.text, /^@worker Publish the update\./);
    assert.equal(
      store.db.prepare('SELECT transport_id AS id FROM messages WHERE id=?').get(message.id).id,
      transportIdOf(reminder.id),
    );
    assert.deepEqual(
      store.inbox('worker').map((item) => item.id),
      [message.id],
    );

    // Another post under the same ID, as after a lost confirmation, travels over IRC again but records nothing new.
    const again = await chat.send('system', message.text, 'work', { transportId: transportIdOf(reminder.id) });
    assert.equal(again.id, message.id);
    assert.equal(store.messages(10, 'work').length, 1);
    assert.deepEqual(reminders.list(), []);
  },
);
