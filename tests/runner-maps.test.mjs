import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT } from '../src/server.mjs';

// An agent runs one process at a time: a chat turn, which the runner keeps in `runner.active`, or an explanation, which
// it keeps in `runner.explaining`. Code that reads the chat turns takes each entry for one; code that means any process
// asks `runner.running(id)`. The ack guard once read the chat turns where it meant any process, so an explanation could
// acknowledge the messages of the agent's next turn. Every line of src/ that reads the chat turns is therefore listed
// here with the reason it means a chat turn, and a new one fails this test until it is decided.
const READERS = {
  'src/pulls.mjs: if (!user && (request.caller !== id || runner.active.get(id)?.conversationId !== direct(id)))':
    "only chat turns in the assigned worker's direct chat can read a PR or write analysis",
  'src/runner.mjs: this.active = new Map();': 'the map itself',
  'src/runner.mjs: return this.active.get(id) ?? this.explaining.get(id) ?? null;': 'running() reads both maps',
  'src/runner.mjs: this.active.set(agent.id, entry);': 'a chat turn starts',
  'src/runner.mjs: this.active.delete(agent.id);': 'a chat turn ends',
  'src/runner.mjs: return [...this.active.values(), ...this.recentTurns];':
    'the long-gap check matches only chat turns and needs their room, messages and outcome',
  'src/runner.mjs: for (const [id, entry] of [...this.active, ...this.explaining]) {': 'close() ends both kinds',
  "src/tasks.mjs: if (runner.active.has(id) || agent.activeMessageId) return 'Agent is processing a message';":
    'a worker that explains is retired like an idle one; its explanation fails and is asked of the lead',
  'src/visuals.mjs: const turn = runner.active.get(from) ?? null;':
    'the conversation and the version of a visual come from a chat turn; an explanation writes no visual',
  'src/visuals.mjs: const turn = runner.active.get(visual.agentId);': 'the comments that a chat turn works on',
  'src/server.mjs: activeConversationId: runner.active.get(agent.id)?.conversationId ?? null,':
    'the agent card shows the conversation of a chat turn; the pid comes from running()',
  'src/server.mjs: const reportConversationId = runner.active.get(agent.id)?.conversationId ?? agent.conversationId;':
    'a blocked report notice uses the worker chat turn room to reach its lead',
  "src/server.mjs: const requestingTurn = from === 'user' ? null : (runner.active.get(from) ?? null);":
    'a restart waits for the chat turn that asked for it',
  "src/server.mjs: const turn = from === 'user' ? null : runner.active.get(from);":
    'a message records the chat turn that it was written in',
  "src/server.mjs: if (store.agent(id).status === 'error' && input.status !== 'error' && !runner.active.has(id))":
    "only a chat turn sets the agent's error, so only one can still be writing it",
  'src/server.mjs: turnConversation: (agentId) => runner.active.get(agentId)?.conversationId ?? null,':
    'a digest item is grouped by the room of the chat turn that held it',
  'src/server.mjs: while (runner.active.size || runner.explaining.size)': 'close() waits for both kinds',
};

async function sources(directory) {
  const entries = await readdir(join(ROOT, directory), { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? sources(join(directory, entry.name))
        : entry.name.endsWith('.mjs')
          ? [join(directory, entry.name)]
          : [],
    ),
  );
  return files.flat();
}

test('every read of the chat turns in src/ means a chat turn, for a stated reason', async () => {
  const found = [];
  for (const file of await sources('src'))
    // eslint-disable-next-line no-restricted-syntax -- a source file of the repository, which no process appends to
    for (const line of (await readFile(join(ROOT, file), 'utf8')).split('\n'))
      if (/\b(?:runner|this)\.active\b/.test(line) && !line.trim().startsWith('//'))
        found.push(`${file}: ${line.trim()}`);
  for (const reader of found)
    assert.ok(
      reader in READERS,
      `${reader}\ntakes every entry of runner.active for a chat turn. Use runner.running(id) where any process, an explanation too, counts; otherwise list the line in READERS with the reason.`,
    );
  for (const reader of Object.keys(READERS))
    assert.ok(found.includes(reader), `${reader}\nis gone; remove it from READERS`);
});
