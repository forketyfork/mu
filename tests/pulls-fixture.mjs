import { createApp } from '../src/server.mjs';
import { readTurn } from '../src/adapters.mjs';
import { main } from '../src/cli.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { FakeChat } from './browser/support.mjs';

export const url = 'https://github.com/example/app/pull/21';
export const diff = `diff --git a/editor.js b/editor.js
--- a/editor.js
+++ b/editor.js
@@ -1,2 +1,3 @@ function edit()
 let draft
-draft = text
+save(text)
+// <img src=x> @lead \u202e
diff --git a/storage.js b/storage.js
--- a/storage.js
+++ b/storage.js
@@ -8 +8 @@
-load()
+restore()
diff --git a/draft.test.js b/draft.test.js
new file mode 100644
--- /dev/null
+++ b/draft.test.js
@@ -0,0 +1 @@
+assert.equal(reloadAfterEdit('draft'), 'draft')
`;
export const metadata = {
  number: 21,
  title: 'Draft <script> @lead',
  head: { sha: 'a'.repeat(40), ref: 'save' },
  base: { sha: 'b'.repeat(40), ref: 'main' },
  changed_files: 3,
  additions: 4,
  deletions: 2,
};

export async function sampleSteps() {
  const guide = await main(['pr', 'guide'], {});
  const sample = /```jsonl\n([\s\S]+?)\n```/.exec(String(guide))[1];
  return sample.split('\n').map((line) => JSON.parse(line));
}

// The records of the guide and its views, without the context that opens the sample.
export async function guideSteps() {
  return (await sampleSteps()).filter((step) => step.kind !== 'context');
}

export async function pullFixture(
  t,
  {
    installed = /** @returns {boolean} */ () => true,
    run = undefined,
    pullModels = async (adapter) => (adapter === 'codex' ? ['demo-model'] : ['local/demo']),
    cliArgs = {},
  } = {},
) {
  const port = await freePort();
  const calls = [];
  const source = { metadata: structuredClone(metadata), diff };
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'pulls'),
    pullWorkspaces: await shortTempDir(t, 'analysis'),
    pricing: offlinePricing(),
    platform: 'darwin',
    installed,
    pullModels,
    cliArgs,
    privatePaths: [],
    chatFactory: (options) => new FakeChat(options),
    github: async (path, raw) => {
      calls.push(path);
      return raw ? source.diff : JSON.stringify({ ...source.metadata, number: Number(path.split('/').at(-1)) });
    },
  });
  const turns = [];
  app.runner.execute = async (command, agent, message, prompt) => {
    const cli = (...args) => main(['pr', args[0], '--id', agent.id, ...args.slice(1)], command.env);
    turns.push({ command, agent, message, prompt });
    if (run) await run({ cli, command, agent, turn: turns.length });
    return {
      ...readTurn('codex', ''),
      text: turns.length === 1 ? 'Ready @lead @all' : 'The draft is saved.',
      sessionId: 'test-session',
    };
  };
  await app.start();
  t.after(async () => {
    await app.close();
  });
  const base = 'http://127.0.0.1:' + port;
  const as =
    (headers) =>
    async (path, input = undefined, method = input === undefined ? 'GET' : 'POST') => {
      const response = await fetch(base + path, { method, headers, body: JSON.stringify(input) });
      return { status: response.status, body: await response.json() };
    };
  const user = as(userHeaders(app));
  const agent = (id) => as({ Authorization: 'Bearer ' + app.identity.issue(id) });
  const open = async (options = {}) => (await user('/api/pulls/open', { url, ...options })).body;
  return { app, base, user, agent, open, turns, source, calls };
}
export async function fakeAnalysis({ cli, turn }) {
  if (turn > 1) return;
  await cli('read');
  for (const file of ['1', '2', '3']) await cli('read', '--file', file);
  for (const step of await sampleSteps()) await cli('step', '--json', JSON.stringify(step));
}
