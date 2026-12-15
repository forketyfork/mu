import test from 'node:test';
import assert from 'node:assert/strict';
import { Chat } from '../src/chat.mjs';
import { Store } from '../src/store.mjs';
import { brokerSkip, startBroker } from './broker.mjs';

test(
  'an analysis worker sends private replies without joining the common IRC channel',
  { skip: brokerSkip },
  async (t) => {
    const port = await startBroker(t);
    const store = new Store();
    const id = 'pr-isolated';
    const direct = 'dm-' + id;
    store.createAgent({ id, role: 'worker', adapter: 'codex', analysis: true, conversationId: direct });
    const chat = new Chat({
      port,
      joinsCommon: (nick) => !store.agent(nick)?.analysis,
      getConversation: (key) => store.conversation(key),
      getConversations: () => store.conversations(),
      onMessage: (...args) => store.addMessage(...args),
    });
    t.after(() => {
      chat.close();
      store.close();
    });
    await chat.start();
    await chat.send('user', 'Read the diff', direct);
    await chat.send(id, 'Ready', direct);
    assert.deepEqual(
      store.messages(2, direct).map((record) => record.text),
      ['Read the diff', 'Ready'],
    );
    assert.deepEqual([...chat.joinedChannels.get(id)], [store.conversation(direct).channel]);
    await assert.rejects(chat.send(id, '@all update', 'common'), /not a member/);
    await chat.send('user', '@all update', 'common');
    assert.equal(store.inbox(id).length, 1);
  },
);
