import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { createLocalFiles, defaultApplication, inspectLocalPath } from '../src/local-files.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { freePort, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { FakeChat } from './browser/support.mjs';

// A tree of things that a message may name: harmless files, and everything that opening would run.
async function tree(t) {
  const root = await shortTempDir(t, 'local-files');
  const at = (...parts) => join(root, ...parts);
  await mkdir(at('docs'));
  await mkdir(at('My Folder'));
  await mkdir(at('release.v2'));
  await mkdir(at('Thing.app/Contents/MacOS'), { recursive: true });
  await writeFile(at('notes.txt'), 'notes');
  await writeFile(at('docs/demo.mp4'), 'video');
  await writeFile(at('My Folder/read me.md'), 'read me');
  await writeFile(at('run.sh'), '#!/bin/sh\n');
  await chmod(at('run.sh'), 0o755);
  await writeFile(at('plain.sh'), 'echo plain\n');
  await writeFile(at('setup.command'), '#!/bin/sh\n');
  await writeFile(at('page.html'), '<script>alert(1)</script>');
  await writeFile(at('tool'), 'binary');
  await chmod(at('tool'), 0o755);
  await writeFile(at('exec.txt'), 'looks harmless');
  await chmod(at('exec.txt'), 0o700);
  await writeFile(at('LICENSE'), 'license');
  await symlink(at('Thing.app'), at('innocent.txt'));
  await symlink(at('notes.txt'), at('alias.txt'));
  await symlink(at('docs'), at('docs-link'));
  execFileSync('mkfifo', [at('pipe.txt')]);
  return { root, at };
}

test('inspectLocalPath opens only displayable files and plain folders', async (t) => {
  const { at } = await tree(t);
  const verdict = async (path) => {
    const { openable, kind } = await inspectLocalPath(path, at('home'));
    return [kind, openable];
  };
  assert.deepEqual(await verdict(at('notes.txt')), ['file', true]);
  assert.deepEqual(await verdict(at('docs/demo.mp4')), ['file', true]);
  assert.deepEqual(await verdict(at('My Folder/read me.md')), ['file', true], 'spaces are part of a name');
  assert.deepEqual(await verdict(at('docs')), ['directory', true]);
  assert.deepEqual(await verdict(at('docs/')), ['directory', true]);
  assert.deepEqual(await verdict(at('My Folder')), ['directory', true]);
  assert.deepEqual(
    await verdict(at('docs-link')),
    ['directory', true],
    'a link to a safe folder is judged by its target',
  );
  assert.deepEqual(await verdict(at('alias.txt')), ['file', true]);
  for (const refused of [
    'run.sh',
    'setup.command',
    'page.html',
    'tool',
    'exec.txt',
    'LICENSE',
    'Thing.app',
    'release.v2',
    'innocent.txt',
  ]) {
    const file = await inspectLocalPath(at(refused), at('home'));
    assert.equal(file.openable, false, refused);
    assert.ok(file.reason, `${refused} says why`);
  }
});

test('inspectLocalPath names the real target and refuses what is no path, or no file or folder', async (t) => {
  const { at } = await tree(t);
  assert.equal((await inspectLocalPath(at('innocent.txt'), at('home'))).real, at('Thing.app'));
  assert.equal(
    (await inspectLocalPath(at('docs/../notes.txt'), at('home'))).path,
    at('notes.txt'),
    'the path is canonical',
  );
  const refuses = (path, status, message) =>
    assert.rejects(
      inspectLocalPath(path, at('home')),
      (/** @type {any} */ error) => error.status === status && message.test(error.message),
      String(path),
    );
  await refuses('notes.txt', 400, /absolute/);
  await refuses('-rf', 400, /absolute/);
  await refuses('--help', 400, /absolute/);
  await refuses('./notes.txt', 400, /absolute/);
  await refuses('file:///tmp/x', 400, /absolute/);
  await refuses('~user/x', 400, /absolute/);
  await refuses('', 400, /non-empty/);
  await refuses(42, 400, /string/);
  await refuses({ toString: () => at('notes.txt') }, 400, /string/);
  await refuses(`${at('notes.txt')}\n`, 400, /control/);
  await refuses(`${at('notes.txt')}\0.png`, 400, /control/);
  await refuses(`/${'a'.repeat(5000)}`, 400, /longer/);
  await refuses(at('missing.txt'), 404, /not available/);
  await refuses(at('notes.txt/child'), 404, /not available/);
  await refuses(at('pipe.txt'), 400, /neither a file nor a folder/);
});

test('inspectLocalPath expands ~/ to the home it is given and no other home', async (t) => {
  const { root, at } = await tree(t);
  assert.equal((await inspectLocalPath('~/notes.txt', root)).path, at('notes.txt'));
  assert.equal((await inspectLocalPath('~/docs/../notes.txt', root)).path, at('notes.txt'));
  await assert.rejects(inspectLocalPath('~', root), /absolute/);
  await assert.rejects(inspectLocalPath('~root/x', root), /absolute/);
});

// The application that macOS names for each type, by the extension of the probe it is asked about.
const APPLICATIONS = {
  '.txt': '/System/Applications/TextEdit.app',
  '.mp4': '/Applications/VLC.app',
  '.md': '/Applications/Zed.app',
};
const applicationOfProbe = async (probe) => APPLICATIONS[extname(probe)] ?? null;

async function service(t, { platform = 'darwin', failure = null, defaultApp = applicationOfProbe } = {}) {
  const { root, at } = await tree(t);
  const port = await freePort();
  const dataDir = await shortTempDir(t, 'local-files-data');
  const runs = [];
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir,
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: /** @type {NodeJS.Platform} */ (platform),
    localFileHome: root,
    defaultApp,
    runOpen: (command, args, options, callback) => {
      runs.push({ command, args, timeout: options.timeout });
      if (failure) callback(Object.assign(new Error('Command failed'), { code: 1 }), '', failure);
      else callback(null, '', '');
    },
  });
  await app.start();
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  const origin = `http://127.0.0.1:${port}`;
  const call = async (path, body, { headers = userHeaders(app), origin: sent = origin, method = 'POST' } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: { ...headers, ...(sent !== null && { Origin: sent }) },
      ...(method === 'POST' && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { app, at, call, runs, origin, probes: join(dataDir, 'local-open') };
}

test('the dashboard checks which paths exist and what it may open', async (t) => {
  const { at, call } = await service(t);
  const { status, body } = await call('/api/local-files/check', {
    paths: [at('docs/demo.mp4'), at('run.sh'), at('missing.txt'), 'relative.txt', '~/notes.txt', at('Thing.app')],
  });
  assert.equal(status, 200);
  assert.equal(body.supported, true);
  assert.deepEqual(
    body.files.map((file) => file && [file.path, file.kind, file.openable]),
    [
      [at('docs/demo.mp4'), 'file', true],
      [at('run.sh'), 'file', false],
      null,
      null,
      [at('notes.txt'), 'file', true],
      [at('Thing.app'), 'directory', false],
    ],
  );
  assert.match(body.files[1].reason, /executable/);
  assert.equal(body.files[0].real, undefined, 'the real path is not sent back');
  assert.equal((await call('/api/local-files/check', { paths: Array(51).fill(at('notes.txt')) })).status, 400);
  assert.equal((await call('/api/local-files/check', { paths: 'x' })).status, 400);
});

test('a file opens with the application that its type has, named by Mu and not by the file', async (t) => {
  const { at, call, runs, probes } = await service(t);
  assert.equal((await call('/api/local-files/open', { path: at('docs/demo.mp4'), action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('docs/demo.mp4'), action: 'reveal' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: '~/notes.txt', action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('alias.txt'), action: 'open' })).status, 200);
  assert.deepEqual(
    runs.map(({ command }) => command),
    Array(4).fill('/usr/bin/open'),
  );
  assert.deepEqual(
    runs.map(({ args }) => args),
    [
      ['-a', '/Applications/VLC.app', '--', at('docs/demo.mp4')],
      ['-R', '--', at('docs/demo.mp4')],
      ['-a', '/System/Applications/TextEdit.app', '--', at('notes.txt')],
      ['-a', '/System/Applications/TextEdit.app', '--', at('notes.txt')],
    ],
  );
  assert.ok(runs.every((run) => run.timeout > 0));
  assert.deepEqual(readdirSync(probes).sort(), ['probe.mp4', 'probe.txt'], 'one empty probe of Mu for each type');
  assert.equal(statSync(join(probes, 'probe.txt')).size, 0);
});

test('a type with no application, or one that runs documents, is not opened', async (t) => {
  const named = { '.txt': '/System/Applications/Utilities/Terminal.app', '.md': '/Applications/iTerm.app' };
  const none = await service(t, { defaultApp: async (probe) => named[extname(probe)] ?? null });
  /** @type {[string, RegExp][]} */
  const cases = [
    ['notes.txt', /Terminal\.app would run it/],
    ['My Folder/read me.md', /iTerm\.app would run it/],
    ['docs/demo.mp4', /no application is set to open \.mp4 files/],
  ];
  for (const [name, why] of cases) {
    const refused = await none.call('/api/local-files/open', { path: none.at(name), action: 'open' });
    assert.equal(refused.status, 409, name);
    assert.match(refused.body.error, why);
    assert.match(refused.body.error, /Reveal it in Finder/);
  }
  const odd = await service(t, { defaultApp: async () => 'TextEdit' });
  assert.equal((await odd.call('/api/local-files/open', { path: odd.at('notes.txt'), action: 'open' })).status, 409);
  assert.deepEqual([none.runs, odd.runs], [[], []]);
});

test('a file that carries its own binding to an application does not choose the application', async (t) => {
  if (process.platform !== 'darwin') return t.skip('needs macOS Launch Services');
  const { at } = await tree(t);
  const binding = at('binding.plist');
  await writeFile(
    binding,
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>bundleidentifier</key><string>com.apple.Terminal</string><key>path</key><string>/System/Applications/Utilities/Terminal.app</string><key>version</key><integer>0</integer></dict></plist>',
  );
  execFileSync('plutil', ['-convert', 'binary1', binding]);
  const hex = (await readFile(binding)).toString('hex');
  execFileSync('xattr', ['-wx', 'com.apple.LaunchServices.OpenWith', hex, at('notes.txt')]);
  assert.match(
    await defaultApplication(at('notes.txt')),
    /Terminal\.app$/,
    'the premise: Launch Services gives that file to Terminal',
  );
  const runs = [];
  const files = createLocalFiles({
    platform: 'darwin',
    home: at('.'),
    run: (_command, args, _options, callback) => {
      runs.push(args);
      callback(null, '', '');
    },
    probeDir: join(await shortTempDir(t, 'local-files-probes'), 'probes'),
  });
  await files.handle({
    request: { method: 'POST', headers: { origin: 'http://x' }, caller: 'user' },
    response: {},
    pathname: '/api/local-files/open',
    body: async () => ({ path: at('notes.txt'), action: 'open' }),
    send: () => {},
    userOnly: () => {},
  });
  assert.equal(runs.length, 1);
  assert.equal(runs[0][0], '-a');
  assert.doesNotMatch(runs[0][1], /Terminal\.app$/);
  assert.deepEqual(runs[0].slice(2), ['--', at('notes.txt')]);
});

test('a folder opens by revealing its first visible item, which never runs anything', async (t) => {
  const { at, call, runs } = await service(t);
  await mkdir(at('plain'));
  await mkdir(at('empty'));
  await writeFile(at('plain/.hidden'), '');
  await writeFile(at('plain/b.txt'), '');
  assert.equal((await call('/api/local-files/open', { path: at('plain'), action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('empty'), action: 'open' })).status, 200);
  assert.deepEqual(
    runs.map((run) => run.args),
    [
      ['-R', '--', at('plain/b.txt')],
      ['-R', '--', at('empty')],
    ],
  );
});

// The checks of the service, with the file system and the clock under the test's control.
async function checking(t, options) {
  const files = createLocalFiles({
    platform: 'darwin',
    home: '/',
    run: (_command, _args, _options, callback) => callback(null, '', ''),
    probeDir: join(await shortTempDir(t, 'local-files-checking'), 'probes'),
    ...options,
  });
  return (paths) => {
    /** @type {any} */
    let answer;
    return files
      .handle({
        request: { method: 'POST', headers: { origin: 'http://x' }, caller: 'user' },
        response: {},
        pathname: '/api/local-files/check',
        body: async () => ({ paths }),
        send: (_response, _status, value) => (answer = value),
        userOnly: () => {},
      })
      .then(() => answer);
  };
}

test('a check answers within its time budget, and never asks the file system for more than a few paths at once', async (t) => {
  let running = 0;
  let peak = 0;
  const slow = new Set(['/slow/1', '/slow/2', '/slow/3']);
  const check = await checking(t, {
    checkBudgetMs: 150,
    inspect: async (/** @type {string} */ path) => {
      running += 1;
      peak = Math.max(peak, running);
      try {
        // An automounted volume that does not answer.
        if (slow.has(path)) await new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { path, kind: 'file', openable: true, real: path };
      } finally {
        running -= 1;
      }
    },
  });
  const started = Date.now();
  const answer = await check(['/a', '/slow/1', '/slow/2', '/slow/3', '/b']);
  assert.ok(Date.now() - started < 2000, 'the answer does not wait for the paths that do not resolve');
  assert.ok(peak <= 2, `at most two lookups at once, saw ${peak}`);
  assert.deepEqual(
    answer.files.map((file) => file && file.path),
    ['/a', null, null, null, null],
    'the paths that were not reached stay text',
  );
});

test('open refuses what would run code, and offers reveal for it', async (t) => {
  const { at, call, runs } = await service(t);
  for (const name of [
    'run.sh',
    'plain.sh',
    'setup.command',
    'tool',
    'exec.txt',
    'Thing.app',
    'innocent.txt',
    'page.html',
  ]) {
    const refused = await call('/api/local-files/open', { path: at(name), action: 'open' });
    assert.equal(refused.status, 403, name);
    assert.match(refused.body.error, /Reveal it in Finder/, name);
  }
  assert.deepEqual(runs, []);
  for (const name of ['run.sh', 'Thing.app', 'innocent.txt'])
    assert.equal((await call('/api/local-files/open', { path: at(name), action: 'reveal' })).status, 200, name);
  assert.deepEqual(
    runs.map((run) => run.args),
    [
      ['-R', '--', at('run.sh')],
      ['-R', '--', at('Thing.app')],
      ['-R', '--', at('Thing.app')],
    ],
  );
});

test('open refuses bad requests before it runs anything', async (t) => {
  const { at, call, runs } = await service(t);
  const bad = [
    [{ path: '-a', action: 'open' }, 400],
    [{ path: '--reveal', action: 'reveal' }, 400],
    [{ path: 'notes.txt', action: 'open' }, 400],
    [{ path: `${at('notes.txt')}\n`, action: 'open' }, 400],
    [{ path: at('missing.txt'), action: 'open' }, 404],
    [{ path: at('pipe.txt'), action: 'open' }, 400],
    [{ path: at('notes.txt'), action: 'run' }, 400],
    [{ path: at('notes.txt') }, 400],
    [{ path: at('notes.txt'), action: ['open'] }, 400],
    [{ path: [at('notes.txt')], action: 'open' }, 400],
    [{ action: 'open' }, 400],
  ];
  for (const [input, status] of bad)
    assert.equal((await call('/api/local-files/open', input)).status, status, JSON.stringify(input));
  assert.deepEqual(runs, []);
});

test('only the dashboard of the user calls the endpoints', async (t) => {
  const { app, at, call, runs } = await service(t);
  const input = { path: at('notes.txt'), action: 'open' };
  for (const path of ['/api/local-files/open', '/api/local-files/check']) {
    const body = path.endsWith('open') ? input : { paths: [at('notes.txt')] };
    assert.equal((await call(path, body, { headers: {} })).status, 401, 'no credential');
    assert.equal((await call(path, body, { headers: { Authorization: 'Bearer nonsense' } })).status, 401);
    assert.equal((await call(path, body, { origin: null })).status, 403, 'no Origin: a script or the CLI');
    assert.equal((await call(path, body, { origin: '' })).status, 403, 'an empty Origin');
    assert.equal((await call(path, body, { origin: 'https://example.com' })).status, 403, 'another site');
    assert.equal((await call(path, body, { origin: 'null' })).status, 403, 'a sandboxed frame');
    assert.equal((await call(path, body, { origin: 'http://127.0.0.1:1' })).status, 403, 'another port');
    assert.equal(
      (await call(path, body, { headers: { ...userHeaders(app), 'Sec-Fetch-Site': 'same-site' } })).status,
      403,
    );
    assert.equal((await call(path, undefined, { method: 'GET' })).status, 405);
  }
  assert.deepEqual(runs, []);
  assert.equal((await call('/api/local-files/open', input)).status, 200, 'the same request from the dashboard');
  assert.equal(runs.length, 1);
});

test('an agent credential cannot open local files', async (t) => {
  const { app, at, call, runs } = await service(t);
  await call('/api/agents', { id: 'worker', role: 'worker', adapter: 'manual', cwd: at('docs'), task: '' });
  const worker = { 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue('worker')}` };
  /** @type {[string, object][]} */
  const requests = [
    ['/api/local-files/open', { path: at('notes.txt'), action: 'open' }],
    ['/api/local-files/check', { paths: [at('notes.txt')] }],
  ];
  for (const [path, body] of requests) {
    const refused = await call(path, body, { headers: worker });
    assert.equal(refused.status, 403, path);
    assert.match(refused.body.error, /Only the user/);
  }
  assert.deepEqual(runs, []);
});

test('a failing open command is reported to the dashboard', async (t) => {
  const { at, call } = await service(t, { failure: 'No application knows how to open it' });
  const failed = await call('/api/local-files/open', { path: at('notes.txt'), action: 'open' });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /No application knows how to open it/);
});

test('other systems than macOS get no file chips and no opening', async (t) => {
  const { at, call, runs } = await service(t, { platform: 'linux' });
  assert.deepEqual((await call('/api/local-files/check', { paths: [at('notes.txt')] })).body, {
    supported: false,
    files: [],
  });
  assert.equal((await call('/api/local-files/open', { path: at('notes.txt'), action: 'open' })).status, 501);
  assert.deepEqual(runs, []);
});
