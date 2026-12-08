import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { shortTempDir } from './isolation.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const scripts = async () => JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).scripts;
// The options of a `node --test` script, without the files it names.
const options = (script) => {
  const words = script.split(/\s+/).slice(2);
  return words.filter((word, index) => word.startsWith('--') || words[index - 1] === '--import');
};
// Runs test files the way a script of package.json does. A test runs in a test file's process, which tells a runner
// that it starts there to report to it; this one reports to the test.
async function runAs(script, files, env = {}) {
  const { NODE_TEST_CONTEXT: _context, ...inherited } = process.env;
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['--test', ...options(script), '--test-reporter=tap', ...files],
      { cwd: ROOT, env: { ...inherited, ...env } },
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    return { code: error.code, output: error.stdout + error.stderr };
  }
}

test('every test script runs each file to its own end, so that the runner receives every result', async (t) => {
  const all = await scripts();
  const runners = Object.entries(all).filter(([, script]) => script.startsWith('node --test '));
  assert.ok(runners.length >= 4);
  for (const [name, script] of runners) {
    // A forced exit can end a file's process before the runner has its results; the runner then drops them silently.
    assert.doesNotMatch(script, /--test-force-exit/, name);
    assert.ok(options(script).join(' ').includes('--import ./tests/exit-guard.mjs'), `${name} loads the exit guard`);
  }
  const directory = await shortTempDir(t, 'test-scripts');
  const file = join(directory, 'many.test.mjs');
  await writeFile(
    file,
    `import test from 'node:test';\n${Array.from({ length: 200 }, (_, index) => `test('quick ${index}', () => {});`).join('\n')}\n`,
  );
  // Under --test-force-exit, nine runs in ten of this file reported fewer than 200 tests, and all as passed.
  for (let round = 0; round < 3; round += 1) {
    const { code, output } = await runAs(all['test:unit'], [file]);
    assert.equal(code, 0, output);
    assert.match(output, /^# tests 200$/m);
    assert.match(output, /^# pass 200$/m);
  }
});

test('a test file that leaves a timer running fails soon after its last test, and says what holds it', async (t) => {
  const directory = await shortTempDir(t, 'test-scripts');
  const file = join(directory, 'leak.test.mjs');
  await writeFile(
    file,
    `import test from 'node:test';\ntest('leaves a timer', () => { setInterval(() => {}, 1000); });\n`,
  );
  const started = Date.now();
  const { code, output } = await runAs((await scripts())['test:unit'], [file], { MU_TEST_EXIT_GRACE_MS: '300' });
  assert.equal(code, 1, output);
  assert.match(output, /leak\.test\.mjs is still running 0\.3 s after its last test, held open by: [^\n]*Timeout/);
  assert.match(output, /^# pass 1$/m, 'the test itself passed');
  assert.ok(Date.now() - started < 20_000, 'the guard ends the file instead of letting it run');
});
