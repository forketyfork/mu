// The pre-push hook keeps main out of reach of a local push: a change reaches main only through a pull request whose
// CI passed. The test pushes from a scratch clone that uses the checkout's hooks to a scratch remote.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ROOT } from '../src/server.mjs';
import { shortTempDir } from './isolation.mjs';

const run = promisify(execFile);
// A test may run inside a git hook, whose GIT_DIR and GIT_INDEX_FILE would point git at Mu's own repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (repo, ...args) => run('git', ['-C', repo, ...args], { env });

async function cloneWithHooks(t) {
  const remote = await shortTempDir(t, 'remote');
  await git(remote, 'init', '-q', '--bare');
  const repo = await shortTempDir(t, 'clone');
  await git(repo, 'init', '-q', '-b', 'work');
  await git(repo, 'config', 'core.hooksPath', join(ROOT, '.githooks'));
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  await git(repo, 'config', 'commit.gpgsign', 'false');
  await git(repo, 'remote', 'add', 'origin', remote);
  await writeFile(join(repo, 'file'), 'x\n');
  await git(repo, 'add', 'file');
  // The commit skips the pre-commit hook, which would run Mu's checks in the scratch clone.
  await git(repo, 'commit', '-q', '--no-verify', '-m', 'change');
  return { remote, repo };
}

// A configuration with safe.bareRepository=explicit refuses `git -C` in a bare repository.
const branchesOf = async (remote) =>
  (await run('git', [`--git-dir=${remote}`, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], { env })).stdout
    .split('\n')
    .filter(Boolean);

test('a push that would update main is refused, and names the pull request flow', async (t) => {
  const { remote, repo } = await cloneWithHooks(t);
  await assert.rejects(git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main'), {
    stderr: /refusing to update main on origin directly[\s\S]*pull request/,
  });
  assert.deepEqual(await branchesOf(remote), []);
});

test('main is refused among other refs of the same push, and nothing of that push is sent', async (t) => {
  const { remote, repo } = await cloneWithHooks(t);
  await assert.rejects(git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/feature', 'HEAD:refs/heads/main'), {
    stderr: /refusing to update main/,
  });
  assert.deepEqual(await branchesOf(remote), []);
});

test('a push of a branch other than main passes the hook', async (t) => {
  const { remote, repo } = await cloneWithHooks(t);
  await git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
  await git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main-notes');
  assert.deepEqual(await branchesOf(remote), ['feature', 'main-notes']);
});
