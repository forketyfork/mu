// A test run that dies while a stand-in it paused is stopped must not leave that stand-in stopped for good.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shortTempDir } from './isolation.mjs';
import { readLines } from './lines.mjs';
import { until } from './wait.mjs';

const GUARD = new URL('stand-in-guard.mjs', import.meta.url).href;

// macOS refuses a signal with EPERM to a group that holds only its leader, exited and not yet reaped; the group still
// exists then, and its process is gone once the reaper (launchd, for a stand-in whose test died) has taken it.
const groupExists = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
};

// A stand-in that runs ends by itself once its parent changes, so one that is still there after the test died is
// stopped. It writes its process ID to a file named for it when it has started.
const STAND_IN = `const parent = process.ppid;
const [file] = process.argv.slice(2);
require('node:fs').writeFileSync(file, process.pid + '\\n');
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 10);
`;

// Plays a test process: it starts the stand-ins detached, as the runner does, and then only waits to be killed.
const OWNER = `const { spawn } = require('node:child_process');
const [directory, standIn, guard] = process.argv.slice(2);
const start = (name, preload) =>
  spawn(process.execPath, [...preload, standIn, directory + '/' + name], { detached: true, stdio: 'ignore' });
start('guarded', ['--import', guard]);
start('bare', []);
setInterval(() => {}, 1000);
`;

test('a stopped stand-in ends when the test process that started it is killed, and one without the guard does not', async (t) => {
  const directory = await shortTempDir(t, 'stand-in');
  const standIn = join(directory, 'stand-in.cjs');
  const ownerScript = join(directory, 'owner.cjs');
  writeFileSync(standIn, STAND_IN);
  writeFileSync(ownerScript, OWNER);
  const owner = spawn(process.execPath, [ownerScript, directory, standIn, GUARD], { stdio: 'ignore' });
  const pids = { guarded: 0, bare: 0 };
  t.after(() => {
    owner.kill('SIGKILL');
    for (const pid of Object.values(pids)) {
      try {
        if (pid) process.kill(-pid, 'SIGKILL');
      } catch (error) {
        // EPERM: the group holds only an exited leader, which is not ours to reap.
        if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
      }
    }
  });
  for (const name of /** @type {const} */ (['guarded', 'bare'])) {
    // The file exists before the process ID is in it, and an empty one would read as 0: this test's own process group.
    await until(
      async () => ([pids[name]] = (await readLines(join(directory, name))).map(Number)).length,
      `the ${name} stand-in to start`,
    );
    process.kill(-pids[name], 'SIGSTOP');
  }
  owner.kill('SIGKILL');
  await once(owner, 'exit');

  await until(() => !groupExists(pids.guarded), 'the watcher to end the stopped stand-in');
  assert.equal(groupExists(pids.bare), true, 'nothing continues a stopped stand-in whose test died');
});
