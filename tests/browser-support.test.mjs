// startBrowser must say at once why a browser that dies at launch is gone, not poll its port until a bare "fetch failed".
// A stand-in binary plays the browser that a sandbox refuses; the test needs no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startBrowser } from './browser/support.mjs';
import { shortTempDir } from './isolation.mjs';

async function standIn(t, script) {
  const binary = join(await shortTempDir(t, 'browser'), 'chrome');
  await writeFile(binary, `#!/bin/sh\n${script}\n`);
  await chmod(binary, 0o755);
  return binary;
}

async function failureOf(t, script) {
  const chrome = await standIn(t, script);
  const started = Date.now();
  const error = await startBrowser(t, { chrome }).then(
    () => assert.fail('startBrowser resolved for a browser that exited'),
    (rejection) => rejection,
  );
  // The polling that this replaces lasts ten seconds.
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  return error;
}

test('a browser that is killed at launch fails at once with its signal and the sandbox as the likely cause', async (t) => {
  // SIGTERM stands for Chrome's SIGABRT: an abort makes macOS write a crash report on every run of the tests.
  const error = await failureOf(t, 'echo "Fatal: unable to get application ASN" >&2\nkill -TERM $$');
  assert.match(error.message, /signal SIGTERM/);
  assert.match(error.message, /before DevTools answered/);
  assert.match(error.message, /sandbox/);
  assert.match(error.message, /escalation does not help/);
  assert.match(error.message, /outside an agent sandbox/);
  assert.match(error.message, /unable to get application ASN/);
  assert.doesNotMatch(error.message, /fetch failed/);
});

test('a browser that exits with a status reports the code, and an empty output is said to be empty', async (t) => {
  const error = await failureOf(t, 'exit 3');
  assert.match(error.message, /code 3/);
  assert.match(error.message, /output was empty/);
});

test('a browser that exits while a helper still holds its output fails at once', async (t) => {
  // A helper left running keeps this file from ending, because it holds the browser's stderr pipe. The hooks of a test
  // run in the order they are added, so this one comes before the one that removes the directory of the pid file.
  let pidFile = '';
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => 0));
    if (pid) process.kill(pid, 'SIGKILL');
  });
  pidFile = join(await shortTempDir(t, 'browser'), 'helper.pid');
  const error = await failureOf(t, `sleep 30 &\necho $! > '${pidFile}'\necho oops >&2\nexit 3`);
  assert.match(error.message, /code 3/);
  assert.match(error.message, /sandbox/);
});

test('a browser that exits as the DevTools connection opens fails with the reason', async (t) => {
  const directory = await shortTempDir(t, 'browser');
  const chrome = join(directory, 'chrome');
  await writeFile(
    chrome,
    `#!/usr/bin/env node
import { createServer } from 'node:http';
const port = Number(process.argv.find((argument) => argument.startsWith('--remote-debugging-port=')).split('=')[1]);
const server = createServer((request, response) => {
  response.end(JSON.stringify({ webSocketDebuggerUrl: \`ws://127.0.0.1:\${port}/devtools/browser/x\` }));
});
server.on('upgrade', (request, socket) => {
  socket.destroy();
  process.exit(7);
});
server.listen(port, '127.0.0.1');
`,
  );
  await chmod(chrome, 0o755);
  const error = await startBrowser(t, { chrome }).then(
    () => assert.fail('startBrowser resolved for a browser that exited'),
    (rejection) => rejection,
  );
  assert.match(error.message, /code 7/);
  assert.match(error.message, /sandbox/);
});

test('a browser that cannot be executed fails with the reason', async (t) => {
  const binary = join(await shortTempDir(t, 'browser'), 'chrome');
  await writeFile(binary, '#!/bin/sh\nexit 0\n');
  await chmod(binary, 0o644);
  await assert.rejects(startBrowser(t, { chrome: binary }), /did not start: .*EACCES/);
});

test('a helper that outlives the browser does not keep the test file running', async (t) => {
  // Chrome's helpers can outlive it, as they do on macOS, and hold its stderr. The file that started the browser must
  // still end once its tests are done; the exit guard of the test scripts fails it otherwise.
  let pidFile = '';
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => 0));
    if (pid) process.kill(pid, 'SIGKILL');
  });
  const directory = await shortTempDir(t, 'browser');
  pidFile = join(directory, 'helper.pid');
  // The helper leaves the process group of the browser, which is stopped with it, as a helper that sets up a session of
  // its own can. The browser exits once the helper has done so.
  const ready = join(directory, 'helper.ready');
  const chrome = await standIn(
    t,
    `perl -MPOSIX -e 'POSIX::setsid(); open(F, ">", $ARGV[0]); close(F); exec "sleep", "30"' '${ready}' &
echo $! > '${pidFile}'
while [ ! -e '${ready}' ]; do sleep 0.02; done
exit 3`,
  );
  const file = join(directory, 'helper.test.mjs');
  await writeFile(
    file,
    `import test from 'node:test';
import { startBrowser } from ${JSON.stringify(new URL('browser/support.mjs', import.meta.url).href)};
test('starts a browser that leaves a helper', async (t) => {
  await startBrowser(t, { chrome: ${JSON.stringify(chrome)} }).catch(() => {});
});
`,
  );
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const started = Date.now();
  const run = await promisify(execFile)(
    process.execPath,
    ['--test', '--import', './tests/exit-guard.mjs', '--test-reporter=tap', file],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...env, MU_TEST_EXIT_GRACE_MS: '2000' } },
  ).catch((error) => error);
  assert.equal(run.code ?? 0, 0, run.stdout + run.stderr);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
});

test('the profile of a browser is deleted although its helpers write to it until they are stopped', async (t) => {
  // Chrome's helpers keep writing to the profile while it is deleted, and the deletion fails with ENOTEMPTY unless the
  // whole group of processes is stopped first. The stand-in leaves such a helper in its group and exits.
  const directory = await shortTempDir(t, 'browser');
  const profileFile = join(directory, 'profile.path');
  const pidFile = join(directory, 'writer.pid');
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => 0));
    if (pid) process.kill(pid, 'SIGKILL');
  });
  const chrome = await standIn(
    t,
    `for argument; do case "$argument" in --user-data-dir=*) profile="\${argument#*=}";; esac; done
echo "$profile" > '${profileFile}'
(while :; do mkdir -p "$profile/Default/Cache"; echo x > "$profile/Default/Cache/f$RANDOM"; done) &
echo $! > '${pidFile}'
exit 3`,
  );
  await t.test('starts the browser', async (inner) => {
    await startBrowser(inner, { chrome }).catch(() => {});
  });
  const profile = (await readFile(profileFile, 'utf8')).trim();
  await assert.rejects(stat(profile), { code: 'ENOENT' }, `${profile} is still there`);
});
