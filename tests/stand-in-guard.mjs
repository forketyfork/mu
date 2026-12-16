// Load this into a stand-in process that a test may stop with SIGSTOP (`node --import <this file's URL> ...`, or an
// import at the top of its script). A stopped process cannot act, and a stand-in runs in a session of its own, as Mu's
// turns do (a detached spawn), so the kernel neither hangs up on it nor continues it when the test process dies: if the
// test run is killed while the stand-in is paused, the stand-in stays stopped for good. The watcher started here runs
// outside the stand-in's process group, where the stop does not reach it, and ends the group once the test is gone.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The watcher signals the whole group, so the stand-in must lead one, as a detached spawn does.
try {
  process.kill(-process.pid, 0);
} catch (error) {
  if (error.code !== 'ESRCH') throw error;
  throw new Error(`The stand-in ${process.pid} does not lead a process group; spawn it with detached: true`, {
    cause: error,
  });
}

// The stand-in's parent is the test process: a test spawns it directly, or Mu's runner does, inside the test process.
spawn(
  process.execPath,
  [fileURLToPath(new URL('stand-in-watcher.mjs', import.meta.url)), String(process.ppid), String(process.pid)],
  { detached: true, stdio: 'ignore' },
).unref();
