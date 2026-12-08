// Loaded into the process of every test file (`--import` in the test scripts of package.json). A test file must end on
// its own once its tests are done: a server, a child process, a socket or a timer that a test leaves open keeps it
// running. The scripts do not use --test-force-exit for that, because the forced exit of a file's process can come
// before the runner has received the file's results, and the runner then reports the tests it received as a pass and
// drops the rest without a word. This guard makes the leak fail instead: when the process is still running some time
// after its last test, it names what holds it open and exits with a failure.
import { after } from 'node:test';

const GRACE_MS = Number(process.env.MU_TEST_EXIT_GRACE_MS ?? 10_000);

after(() => {
  const timer = setTimeout(() => {
    const open = process.getActiveResourcesInfo();
    process.stderr.write(
      `\n${process.argv[1]} is still running ${GRACE_MS / 1000} s after its last test, held open by: ${open.join(', ') || 'nothing that Node reports'}. Close what its tests open, in t.after.\n`,
    );
    process.exit(1);
  }, GRACE_MS);
  // The guard itself must not keep the process running.
  timer.unref();
});
