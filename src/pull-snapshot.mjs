import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { parsePatch } from './visual-patch.mjs';
import { visibleParts } from './visual-spec.mjs';
import { httpError as bad } from './http-error.mjs';
import { pullURL } from '../public/pull-link.js';

const run = promisify(execFile);
const visible = (text) =>
  visibleParts(text)
    .map((part) => (part.unseen ? '⟦' + part.text + '⟧' : part.text))
    .join('');

export async function github(path, diff) {
  try {
    const { stdout } = await run(
      'gh',
      ['api', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github' + (diff ? '.diff' : '+json'), path],
      {
        timeout: 45000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'buffer',
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      },
    );
    return new TextDecoder('utf-8', { fatal: true }).decode(stdout);
  } catch (error) {
    const problem =
      error.code === 'ENOENT'
        ? 'Install gh and make it available to the Mu service.'
        : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ? 'GitHub response exceeds 8 MiB.'
          : error.killed
            ? 'GitHub request timed out.'
            : error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
              ? 'The response is not UTF-8.'
              : 'Check repository access and gh auth status. ' + String(error.stderr ?? error.message).slice(0, 360);
    throw bad('Could not get the ' + (diff ? 'diff' : 'pull request') + ' from GitHub. ' + problem, 502);
  }
}

export async function fetchPull(key, read = github) {
  const [owner, repo, number] = key.split('/');
  const endpoint = `repos/${owner}/${repo}/pulls/${number}`;
  async function metadata() {
    const data = JSON.parse(await read(endpoint, false));
    if (
      data.number !== Number(number) ||
      ![data.head?.sha, data.base?.sha].every((sha) => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))
    )
      throw bad('Invalid GitHub pull request metadata', 502);
    return data;
  }
  const before = await metadata();
  const diff = await read(endpoint, true);
  const after = await metadata();
  if (before.head.sha !== after.head.sha || before.base.sha !== after.base.sha)
    throw bad('The pull request changed during import. Refresh to fetch it again.', 409);
  let files;
  try {
    files =
      diff === '' ? [] : parsePatch(diff, { files: 3000, lines: 50000, headingChars: 4096, pathChars: 4096 }).files;
  } catch (error) {
    throw bad('Cannot display the full GitHub diff. ' + error.message, 502);
  }
  let additions = 0,
    deletions = 0;
  const outline = files.map((file, i) => {
    let plus = 0,
      minus = 0;
    for (const hunk of file.hunks) {
      hunk.heading = visible(hunk.heading);
      for (const line of hunk.lines) {
        if (line.kind === 'add') plus++;
        if (line.kind === 'delete') minus++;
        line.text = visible(line.text);
      }
    }
    additions += plus;
    deletions += minus;
    return {
      file: i + 1,
      path: file.path,
      status: file.status,
      plus,
      minus,
      hunks: file.hunks.map((h) => ({ old: h.oldStart, oldCount: h.oldCount, new: h.newStart, newCount: h.newCount })),
    };
  });
  if (files.length !== after.changed_files || additions !== after.additions || deletions !== after.deletions)
    throw bad(
      `Incomplete GitHub diff. Expected ${after.changed_files} files, +${after.additions} −${after.deletions}. Received ${files.length} files, +${additions} −${deletions}.`,
      502,
    );
  const digest = createHash('sha256').update(diff).digest('hex');
  return {
    summary: {
      key,
      url: pullURL(key),
      title: visible(after.title),
      branch: visible(after.head.ref),
      base: visible(after.base.ref),
      head: after.head.sha,
      baseSha: after.base.sha,
      files: files.length,
      additions,
      deletions,
    },
    outline,
    files,
    digest,
  };
}
