// startBrowser must say at once why a browser that dies at launch is gone, not poll its port until the test times out.
// A stand-in binary plays the browser that a sandbox refuses; the test needs no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cdp, sleep, startBrowser } from './browser/support.mjs';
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
  // Polling the port of a browser that is gone would last until the test's own timeout.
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

// A cold browser on a loaded runner can take longer to open its DevTools port than any fixed number of tries allows.
test('the DevTools port is polled for as long as the browser runs, however long it takes to open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refused = 0;
  let open = false;
  const server = createServer((request, response) => {
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  });
  server.on('connection', (socket) => {
    if (open) return;
    refused += 1;
    socket.destroy();
  });
  server.on('upgrade', (request, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  // The browser goes away once the port has answered, which ends cdp() without a real DevTools connection.
  const gone = new Error('the browser is gone');
  let settled = false;
  const connecting = cdp(port, () => (open ? gone : undefined)).then(
    () => assert.fail('cdp resolved without a DevTools connection'),
    (error) => {
      settled = true;
      return error;
    },
  );
  // A refused try waits 100 ms for the next. The mocked clock moves on until 600 tries, a minute or more of them, were
  // refused; the server counts a try before cdp() starts its wait, so the clock moves on whether or not one is pending.
  while (refused < 600 && !settled) {
    t.mock.timers.tick(100);
    await new Promise(setImmediate);
  }
  open = true;
  while (!settled) {
    t.mock.timers.tick(100);
    await new Promise(setImmediate);
  }
  const error = await connecting;
  assert.equal(error, gone, `cdp gave up after ${refused} tries: ${error.message}`);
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
  // Chrome's helpers keep writing to the profile while it is deleted. The deletion fails with ENOTEMPTY unless the whole
  // group of processes is stopped first, and kill returns before the processes are gone: a deletion right after it can
  // be undone by a helper that has not died yet. The stand-in leaves helpers in its group that run `mkdir -p` over and
  // over, and exits. One round of the race lost it in about 4 of 10 runs before the fix, so the test runs several.
  const ROUNDS = 6;
  const directory = await shortTempDir(t, 'browser');
  const profilesFile = join(directory, 'profiles');
  const groupsFile = join(directory, 'groups');
  const lines = async (file) => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  t.after(async () => {
    for (const group of await lines(groupsFile)) {
      try {
        process.kill(-Number(group), 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  });
  const chrome = await standIn(
    t,
    `for argument; do case "$argument" in --user-data-dir=*) profile="\${argument#*=}";; esac; done
echo "$profile" >> '${profilesFile}'
echo $$ >> '${groupsFile}'
for writer in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do
  (while :; do mkdir -p "$profile/Default/Cache/$writer"; echo x > "$profile/Default/Cache/$writer/f$RANDOM"; done) &
done
exit 3`,
  );
  for (let round = 1; round <= ROUNDS; round++) {
    await t.test(`starts the browser, round ${round}`, async (inner) => {
      await startBrowser(inner, { chrome }).catch(() => {});
    });
  }
  // A write that was late would have come by now.
  await sleep(200);
  const profiles = await lines(profilesFile);
  assert.equal(profiles.length, ROUNDS);
  const left = (
    await Promise.all(
      profiles.map((profile) =>
        stat(profile).then(
          () => profile,
          () => null,
        ),
      ),
    )
  ).filter(Boolean);
  assert.deepEqual(left, [], 'profiles that came back or were never deleted');
});
