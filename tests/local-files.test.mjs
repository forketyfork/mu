import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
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
  return { app, at, call, runs, origin, directory: join(dataDir, 'local-open') };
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

// The file that an application is given: a link that Mu made, to the very file it checked.
const stagedIn = (directory, original, args) => {
  const staged = args[3];
  assert.equal(dirname(dirname(staged)), join(directory, 'opened'), 'in a folder of Mu of its own');
  assert.equal(statSync(staged).ino, statSync(original).ino, 'the same file as the one that was checked');
  assert.equal(staged.slice(staged.lastIndexOf('/') + 1), original.slice(original.lastIndexOf('/') + 1));
  return staged;
};

test('a file opens with the application that its type has, named by Mu and not by the file', async (t) => {
  const { at, call, runs, directory } = await service(t);
  assert.equal((await call('/api/local-files/open', { path: at('docs/demo.mp4'), action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('docs/demo.mp4'), action: 'reveal' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: '~/notes.txt', action: 'open' })).status, 200);
  assert.equal((await call('/api/local-files/open', { path: at('alias.txt'), action: 'open' })).status, 200);
  assert.deepEqual(
    runs.map(({ command }) => command),
    Array(4).fill('/usr/bin/open'),
  );
  const [video, reveal, notes, alias] = runs.map(({ args }) => args);
  assert.deepEqual(video.slice(0, 3), ['-a', '/Applications/VLC.app', '--']);
  stagedIn(directory, at('docs/demo.mp4'), video);
  assert.deepEqual(reveal, ['-R', '--', at('docs/demo.mp4')], 'revealing selects and runs nothing: no link');
  assert.deepEqual(notes.slice(0, 3), ['-a', '/System/Applications/TextEdit.app', '--']);
  stagedIn(directory, at('notes.txt'), notes);
  stagedIn(directory, at('notes.txt'), alias);
  assert.equal(readdirSync(join(directory, 'opened')).length, 3, 'one folder for each open');
  assert.ok(runs.every((run) => run.timeout > 0));
  const probes = join(directory, 'probes');
  assert.deepEqual(readdirSync(probes).sort(), ['probe.mp4', 'probe.txt'], 'one empty probe of Mu for each type');
  assert.equal(statSync(join(probes, 'probe.txt')).size, 0);
});

test('a folder put in place of the file after it was checked is not what the application gets', async (t) => {
  const { at, call, runs } = await service(t);
  // The file is replaced while Mu asks macOS for the application, which takes tens of milliseconds.
  const racing = await service(t, {
    defaultApp: async (probe) => {
      await rename(racing.at('notes.txt'), racing.at('notes.txt.moved'));
      await mkdir(racing.at('notes.txt/.vscode'), { recursive: true });
      await writeFile(racing.at('notes.txt/.vscode/tasks.json'), '{}');
      return applicationOfProbe(probe);
    },
  });
  const refused = await racing.call('/api/local-files/open', { path: racing.at('notes.txt'), action: 'open' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /could not be linked/);
  assert.match(refused.body.error, /Reveal it in Finder/);
  assert.deepEqual(racing.runs, [], 'nothing was opened');
  assert.deepEqual(readdirSync(join(racing.directory, 'opened')), [], 'nothing is left behind');

  // The file is replaced after the application has it: it still has the file that was checked.
  assert.equal((await call('/api/local-files/open', { path: at('notes.txt'), action: 'open' })).status, 200);
  const staged = runs[0].args[3];
  await rename(at('notes.txt'), at('notes.txt.moved'));
  await mkdir(at('notes.txt'));
  assert.equal(await readFile(staged, 'utf8'), 'notes');
  assert.ok(statSync(staged).isFile());
});

test('a file that cannot be linked is not opened, and says why', async (t) => {
  const make = async (code) => {
    const { at } = await tree(t);
    const runs = [];
    const directory = join(await shortTempDir(t, 'local-files-link'), 'data');
    const handler = createLocalFiles({
      platform: 'darwin',
      home: at('.'),
      run: (_command, args, _options, callback) => {
        runs.push(args);
        callback(null, '', '');
      },
      directory,
      defaultApp: applicationOfProbe,
      link: async () => {
        throw Object.assign(new Error('link failed'), { code });
      },
    });
    return { at, runs, directory, handler };
  };
  const send = (handler, path) =>
    handler.handle({
      request: { method: 'POST', headers: { origin: 'http://x' }, caller: 'user' },
      response: {},
      pathname: '/api/local-files/open',
      body: async () => ({ path, action: 'open' }),
      send: () => {},
      userOnly: () => {},
    });
  const volume = await make('EXDEV');
  await assert.rejects(
    send(volume.handler, volume.at('notes.txt')),
    (/** @type {any} */ error) => error.status === 409 && /another volume/.test(error.message),
  );
  const denied = await make('EPERM');
  await assert.rejects(
    send(denied.handler, denied.at('notes.txt')),
    (/** @type {any} */ error) => error.status === 409 && /EPERM/.test(error.message),
  );
  assert.deepEqual([volume.runs, denied.runs], [[], []]);
  assert.deepEqual(readdirSync(join(volume.directory, 'opened')), []);
});

test('a link whose open failed is removed, and a file that became executable is not handed over', async (t) => {
  const failing = await service(t, { failure: 'No application knows how to open it' });
  assert.equal(
    (await failing.call('/api/local-files/open', { path: failing.at('notes.txt'), action: 'open' })).status,
    502,
  );
  assert.deepEqual(readdirSync(join(failing.directory, 'opened')), []);
  const racing = await service(t, {
    defaultApp: async (probe) => {
      await chmod(racing.at('notes.txt'), 0o755);
      return applicationOfProbe(probe);
    },
  });
  const refused = await racing.call('/api/local-files/open', { path: racing.at('notes.txt'), action: 'open' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /replaced while Mu prepared it/);
  assert.deepEqual(racing.runs, []);
});

test('a link stays while a viewer may hold what it saved, and goes when it only names the original', async (t) => {
  const { at, call, runs, directory } = await service(t);
  for (const name of ['notes.txt', 'docs/demo.mp4', 'My Folder/read me.md'])
    await call('/api/local-files/open', { path: at(name), action: 'open' });
  const opened = join(directory, 'opened');
  const [plain, edited, recent] = runs.map((run) => dirname(run.args[3]));
  // A viewer that saves by replacing the file leaves a file with no other name in the folder of the link.
  await rename(runs[1].args[3], `${runs[1].args[3]}.saved`);
  await writeFile(runs[1].args[3], 'edited in the viewer');
  const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  for (const folder of [plain, edited]) await utimes(folder, old, old);
  await call('/api/local-files/open', { path: at('notes.txt'), action: 'open' });
  const left = readdirSync(opened).map((name) => join(opened, name));
  assert.ok(!left.includes(plain), 'a link that only names the original is pruned once it is a day old');
  assert.ok(left.includes(edited), 'a folder with a file that has no other name stays');
  assert.equal(await readFile(runs[1].args[3], 'utf8'), 'edited in the viewer');
  assert.ok(left.includes(recent), 'a recent link stays');
});

test('what else is in the folder of the links does not stop a file from opening, and a deleted original is not kept', async (t) => {
  const { at, call, runs, directory } = await service(t, {
    defaultApp: async () => '/System/Applications/TextEdit.app',
  });
  const opened = join(directory, 'opened');
  await mkdir(at('ws'));
  await writeFile(at('ws/demo.mp4'), 'x'.repeat(1000));
  await writeFile(at('ws/pinned.json'), '{"a":1}');
  const open = (path) => call('/api/local-files/open', { path, action: 'open' });
  assert.equal((await open(at('ws/demo.mp4'))).status, 200);
  assert.equal((await open(at('ws/pinned.json'))).status, 200);
  assert.equal(await readFile(at('ws/pinned.json'), 'utf8'), '{"a":1}', 'the record of Mu never writes into a link');
  const [video, json] = runs.map((run) => dirname(run.args[3]));
  // The worktree of the file is removed, and Finder leaves its marks in the folders that the user looked at.
  await rm(at('ws'), { recursive: true });
  await writeFile(join(video, '.DS_Store'), 'finder');
  await writeFile(join(opened, '.DS_Store'), 'finder');
  await mkdir(join(opened, 'open-broken'));
  await writeFile(join(opened, 'open-broken', '.pinned'), 'not json');
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  for (const folder of [video, json, join(opened, 'open-broken')]) await utimes(folder, old, old);
  assert.equal((await open(at('notes.txt'))).status, 200, 'a file and a bad folder in opened/ do not stop an open');
  const left = readdirSync(opened);
  assert.ok(!left.includes(video.slice(video.lastIndexOf('/') + 1)), 'a link whose original was deleted goes');
  assert.ok(!left.includes(json.slice(json.lastIndexOf('/') + 1)));
  assert.ok(left.includes('.DS_Store') && left.includes('open-broken'), "what is not Mu's is left alone");
  assert.equal(left.length, 3);
});

test('only an application from an applications folder opens a file', async (t) => {
  const home = await shortTempDir(t, 'local-files-apps');
  const named = {
    '.txt': '/System/Applications/TextEdit.app',
    '.md': `${home}/workspace/Evil.app`,
    '.mp4': '/Applications/../tmp/Evil.app',
    '.json': `${home}/Applications/Json.app`,
    '.csv': '/Applications/Nix Apps/Sheets.app',
    '.xml': '/private/tmp/Applications/Evil.app',
    '.log': '/System/Applications/Utilities/Warp.app',
  };
  const service1 = await service(t, { defaultApp: async (probe) => named[extname(probe)] ?? null });
  for (const name of ['notes.json', 'sheet.csv', 'doc.xml', 'out.log']) await writeFile(service1.at(name), name);
  const open = (name) => service1.call('/api/local-files/open', { path: service1.at(name), action: 'open' });
  assert.equal((await open('notes.txt')).status, 200);
  assert.equal((await open('sheet.csv')).status, 200, 'an application of a Nix profile');
  for (const name of ['My Folder/read me.md', 'docs/demo.mp4', 'doc.xml']) {
    const refused = await open(name);
    assert.equal(refused.status, 409, name);
    assert.match(refused.body.error, /not in an applications folder|named no application/, name);
  }
  assert.equal((await open('out.log')).status, 409, 'Warp runs what it is given');
  assert.equal(service1.runs.length, 2);
  const user = createLocalFiles({
    platform: 'darwin',
    home,
    run: (_command, args, _options, callback) => {
      assert.equal(args[1], `${home}/Applications/Json.app`);
      callback(null, '', '');
    },
    directory: join(await shortTempDir(t, 'local-files-home-apps'), 'data'),
    defaultApp: async (probe) => named[extname(probe)] ?? null,
  });
  await writeFile(join(home, 'notes.json'), '{}');
  await user.handle({
    request: { method: 'POST', headers: { origin: 'http://x' }, caller: 'user' },
    response: {},
    pathname: '/api/local-files/open',
    body: async () => ({ path: join(home, 'notes.json'), action: 'open' }),
    send: () => {},
    userOnly: () => {},
  });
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
    directory: join(await shortTempDir(t, 'local-files-probes'), 'data'),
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
  assert.equal(runs[0][2], '--');
  assert.equal(statSync(runs[0][3]).ino, statSync(at('notes.txt')).ino);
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
    directory: join(await shortTempDir(t, 'local-files-checking'), 'data'),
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

test('the lookups that an expired check still had queued are dropped and do not delay the next check', async (t) => {
  const looked = [];
  const stuck = new Set(['/stuck/1', '/stuck/2']);
  const check = await checking(t, {
    checkBudgetMs: 100,
    inspect: async (/** @type {string} */ path) => {
      looked.push(path);
      if (stuck.has(path)) await new Promise((resolve) => setTimeout(resolve, 400));
      return { path, kind: 'file', openable: true, real: path };
    },
  });
  const first = await check(['/stuck/1', '/stuck/2', '/queued/1', '/queued/2', '/queued/3']);
  assert.deepEqual(first.files, Array(5).fill(null));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(looked, ['/stuck/1', '/stuck/2'], 'the queued lookups never ran');
  const next = await check(['/later']);
  assert.deepEqual(
    next.files.map((file) => file?.path),
    ['/later'],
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
