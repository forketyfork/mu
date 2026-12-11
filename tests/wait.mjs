// Waits for a condition with no deadline of its own. Whatever a test waits for (a child process that starts, a turn
// that ends, a file that appears) takes as long as the machine needs, which is seconds on an idle one and minutes when
// many test runs share it, so any limit chosen here is a guess that fails the test for nothing. A condition that never
// holds is caught by the runner's per-test timeout (`--test-timeout` in the test scripts of package.json); this helper
// only says on stderr what it still waits for.
const REMINDER_MS = 30_000;

/**
 * @param {() => unknown | Promise<unknown>} check
 * @param {string | (() => string)} [what] names the condition, or says how far it is from holding
 * @param {{ intervalMs?: number }} [options]
 */
export async function until(check, what = 'a condition', { intervalMs = 10 } = {}) {
  const started = Date.now();
  let reminded = false;
  while (!(await check())) {
    if (!reminded && Date.now() - started > REMINDER_MS) {
      reminded = true;
      process.stderr.write(
        `Still waiting after ${REMINDER_MS / 1000} s for: ${typeof what === 'function' ? what() : what}\n`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
