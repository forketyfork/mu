import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { createLocalFiles, inspectLocalPath } from '../src/local-files.mjs';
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
  const verdict = (path) => {
    const { openable, kind } = inspectLocalPath(path, at('home'));
    return [kind, openable];
  };
  assert.deepEqual(verdict(at('notes.txt')), ['file', true]);
  assert.deepEqual(verdict(at('docs/demo.mp4')), ['file', true]);
  assert.deepEqual(verdict(at('My Folder/read me.md')), ['file', true], 'spaces are part of a name');
  assert.deepEqual(verdict(at('docs')), ['directory', true]);
  assert.deepEqual(verdict(at('docs/')), ['directory', true]);
  assert.deepEqual(verdict(at('My Folder')), ['directory', true]);
  assert.deepEqual(verdict(at('docs-link')), ['directory', true], 'a link to a safe folder is judged by its target');
  assert.deepEqual(verdict(at('alias.txt')), ['file', true]);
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
    const file = inspectLocalPath(at(refused), at('home'));
    assert.equal(file.openable, false, refused);
    assert.ok(file.reason, `${refused} says why`);
  }
});

test('inspectLocalPath names the real target and refuses what is no path, or no file or folder', async (t) => {
  const { at } = await tree(t);
  assert.equal(inspectLocalPath(at('innocent.txt'), at('home')).real, at('Thing.app'));
  assert.equal(inspectLocalPath(at('docs/../notes.txt'), at('home')).path, at('notes.txt'), 'the path is canonical');
  const refuses = (path, status, message) =>
    assert.throws(
      () => inspectLocalPath(path, at('home')),
      (/** @type {any} */ error) => error.status === status && message.test(error.message),
      String(path),
    );
  refuses('notes.txt', 400, /absolute/);
  refuses('-rf', 400, /absolute/);
  refuses('--help', 400, /absolute/);
  refuses('./notes.txt', 400, /absolute/);
  refuses('file:///tmp/x', 400, /absolute/);
  refuses('~user/x', 400, /absolute/);
  refuses('', 400, /non-empty/);
  refuses(42, 400, /string/);
  refuses({ toString: () => at('notes.txt') }, 400, /string/);
  refuses(`${at('notes.txt')}\n`, 400, /control/);
  refuses(`${at('notes.txt')}\0.png`, 400, /control/);
  refuses(`/${'a'.repeat(5000)}`, 400, /longer/);
  refuses(at('missing.txt'), 404, /not available/);
  refuses(at('notes.txt/child'), 404, /not available/);
  refuses(at('pipe.txt'), 400, /neither a file nor a folder/);
});

test('inspectLocalPath expands ~/ to the home it is given and no other home', async (t) => {
  const { root, at } = await tree(t);
  assert.equal(inspectLocalPath('~/notes.txt', root).path, at('notes.txt'));
  assert.equal(inspectLocalPath('~/docs/../notes.txt', root).path, at('notes.txt'));
  assert.throws(() => inspectLocalPath('~', root), /absolute/);
  assert.throws(() => inspectLocalPath('~root/x', root), /absolute/);
});

async function service(t, { platform = 'darwin', failure = null } = {}) {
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
      headers: { ...headers, ...(sent && { Origin: sent }) },
      ...(method === 'POST' && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { app, at, call, runs, origin, staging: join(dataDir, 'local-open') };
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

test('open reveals with an argument array and opens a link that Mu owns, never the path it was given', async (t) => {
  const { at, call, runs, staging } = await service(t);
  assert.equal((await call('/api/local-files/open', { path: at('docs/demo.mp4'), action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('docs/demo.mp4'), action: 'reveal' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: '~/notes.txt', action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('alias.txt'), action: 'open' })).status, 200);
  assert.deepEqual(
    runs.map(({ command }) => command),
    Array(4).fill('/usr/bin/open'),
  );
  const [video, reveal, home, alias] = runs.map(({ args }) => args);
  assert.deepEqual(reveal, ['-R', '--', at('docs/demo.mp4')]);
  for (const [args, name, original] of [
    [video, 'demo.mp4', at('docs/demo.mp4')],
    [home, 'notes.txt', at('notes.txt')],
    [alias, 'notes.txt', at('notes.txt')],
  ]) {
    assert.equal(args.length, 2);
    assert.equal(args[0], '--');
    assert.equal(dirname(dirname(args[1])), staging, 'the link is in the staging directory of Mu');
    assert.equal(basename(args[1]), name, 'the application sees the name of the file');
    assert.equal(statSync(args[1]).ino, statSync(original).ino, 'the link is the same file');
    assert.equal(lstatSync(args[1]).isSymbolicLink(), false);
  }
  assert.ok(runs.every((run) => run.timeout > 0));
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

// A service whose link call is replaced, to play the file systems and the races that a real one rarely shows.
async function withLink(t, link) {
  const dataDir = await shortTempDir(t, 'local-files-link');
  const staging = join(dataDir, 'local-open');
  const runs = [];
  const { root, at } = await tree(t);
  const files = createLocalFiles({
    platform: 'darwin',
    home: root,
    run: (_command, args, _options, callback) => {
      runs.push(args);
      callback(null, '', '');
    },
    stagingDir: staging,
    link,
  });
  const open = (path) =>
    files.handle({
      request: { method: 'POST', headers: { origin: 'http://x' }, caller: 'user' },
      response: {},
      pathname: '/api/local-files/open',
      body: async () => ({ path, action: 'open' }),
      send: () => {},
      userOnly: () => {},
    });
  return { at, open, runs, staging };
}

test('a file that cannot be linked is not opened, and the dashboard is told to reveal it', async (t) => {
  const { at, open, runs, staging } = await withLink(t, () => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  });
  await assert.rejects(
    open(at('notes.txt')),
    (/** @type {any} */ error) => error.status === 409 && /EXDEV.*Reveal it in Finder/.test(error.message),
  );
  assert.deepEqual([runs, readdirSync(staging)], [[], []], 'nothing ran and no empty staging folder is left');
});

test('a file that became something else before it was linked is not opened', async (t) => {
  const swapped = (/** @type {string} */ _real, /** @type {string} */ staged) => {
    copyFileSync(join(import.meta.dirname, '../package.json'), staged);
    chmodSync(staged, 0o755);
  };
  const { at, open, runs, staging } = await withLink(t, swapped);
  await assert.rejects(
    open(at('notes.txt')),
    (/** @type {any} */ error) => error.status === 409 && /changed while it was checked/.test(error.message),
  );
  assert.deepEqual([runs, readdirSync(staging)], [[], []]);
  const symlinked = await withLink(t, (real, staged) => symlinkSync(real, staged));
  await assert.rejects(
    symlinked.open(symlinked.at('notes.txt')),
    (/** @type {any} */ error) => error.status === 409,
    'a link that is a symbolic link is not a file',
  );
  assert.deepEqual(symlinked.runs, []);
});

test('the staging directory is cleared when the service starts and old links are pruned', async (t) => {
  const dataDir = await shortTempDir(t, 'local-files-staging');
  const staging = join(dataDir, 'local-open');
  await mkdir(join(staging, 'left-over'), { recursive: true });
  await writeFile(join(staging, 'left-over', 'old.txt'), 'old');
  let clock = Date.now();
  const { root, at } = await tree(t);
  const files = createLocalFiles({
    platform: 'darwin',
    home: root,
    run: (_command, _args, _options, callback) => callback(null, '', ''),
    stagingDir: staging,
    now: () => clock,
  });
  assert.deepEqual(readdirSync(staging), [], 'cleared at the start');
  const open = (path) =>
    files.handle({
      request: { method: 'POST', headers: { origin: 'http://x' }, caller: 'user' },
      response: {},
      pathname: '/api/local-files/open',
      body: async () => ({ path, action: 'open' }),
      send: () => {},
      userOnly: () => {},
    });
  await open(at('notes.txt'));
  assert.equal(readdirSync(staging).length, 1);
  clock += 61 * 60 * 1000;
  await open(at('docs/demo.mp4'));
  assert.equal(readdirSync(staging).length, 1, 'the first link is pruned, the second stays');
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
    assert.equal((await call(path, body, { origin: '' })).status, 403, 'no Origin: a script or the CLI');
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
