// The files and folders that a chat message names by path, which the dashboard shows as chips that open the item or
// reveal it in Finder. The endpoints run a local command on a click in a browser, so every decision here is made on
// the server and refuses by default. See "Local file links" in docs/architecture.md.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, opendirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, normalize } from 'node:path';
import { httpError as bad } from './http-error.mjs';

const OPEN = '/usr/bin/open';
const MAX_PATH_LENGTH = 4096;
const MAX_CHECKED_PATHS = 50;
const OPEN_TIMEOUT_MS = 10_000;
// A staged link of a file that was opened stays for the application that reads it later, and goes after this long.
const STAGED_MS = 60 * 60 * 1000;

// Opening a file asks Launch Services for its default application, as a double click does. That is safe only for
// types whose default application displays them. The list is closed on purpose: a type that is not here, including
// every script, application, package, disk image, link file and macro-bearing document, is offered for reveal only.
// HTML and SVG are left out because a browser runs their scripts, and Mu runs agent HTML only in a sandboxed frame.
const OPENABLE_EXTENSIONS = new Set(
  `
  txt md markdown rst adoc tex log diff patch json jsonl ndjson yaml yml toml ini csv tsv xml
  js mjs cjs ts tsx jsx css scss kt kts java go rs zig c h cpp hpp swift sql
  png jpg jpeg gif webp heic bmp tif tiff ico
  mp4 mov m4v webm mkv avi mp3 m4a wav aac flac ogg
  pdf rtf docx xlsx pptx pages numbers key odt ods odp epub
  `
    .trim()
    .split(/\s+/)
    .map((extension) => `.${extension}`),
);

/** @typedef {(command: string, args: string[], options: { timeout: number }, callback: (error: Error | null, stdout: string, stderr: string) => void) => unknown} RunOpen */

/**
 * @typedef {{ path: string, kind: 'file' | 'directory', openable: boolean, reason?: string }} LocalFile
 * `path` is the absolute path the caller named, with `~/` expanded; the real path is what the commands get.
 */

/**
 * Resolves what a client named and decides what may be done with it. It reads the file system synchronously and the
 * caller spawns its command in the same turn, so that nothing replaces the file between the decision and the command
 * except during the start of the command itself.
 * @param {unknown} input
 * @param {string} home
 * @returns {LocalFile & { real: string }}
 */
export function inspectLocalPath(input, home) {
  if (typeof input !== 'string' || !input) throw bad('path must be a non-empty string');
  if (input.length > MAX_PATH_LENGTH) throw bad(`path is longer than ${MAX_PATH_LENGTH} characters`);
  if (/\p{Cc}/u.test(input)) throw bad('path must not contain control characters');
  let path;
  if (input.startsWith('~/')) path = join(home, input.slice(2));
  else if (input.startsWith('/')) path = normalize(input);
  else throw bad('path must be absolute or start with ~/');
  let real;
  let stat;
  try {
    real = realpathSync(path);
    stat = statSync(real);
  } catch (error) {
    throw bad(`${path} is not available: ${error.code ?? error.message}`, 404);
  }
  if (!stat.isFile() && !stat.isDirectory()) throw bad(`${path} is neither a file nor a folder`, 400);
  // Launch Services decides by the name of the target, so a link is judged by what it points to.
  const extension = extname(basename(real)).toLowerCase();
  const kind = stat.isDirectory() ? 'directory' : 'file';
  let reason;
  if (kind === 'directory') {
    // A package, such as an application, is a folder with an extension, and opening it runs it.
    if (extension) reason = `a folder with the extension ${extension} may be a package that runs code`;
  } else if (stat.mode & 0o111) reason = 'it is executable';
  else if (!OPENABLE_EXTENSIONS.has(extension))
    reason = extension ? `${extension} files are not on the list of types Mu opens` : 'it has no file type';
  return { path, real, kind, openable: !reason, ...(reason && { reason }) };
}

/**
 * @param {{ platform?: string, home?: string, run?: RunOpen, stagingDir: string, now?: () => number, link?: typeof linkSync }} options
 * `stagingDir` is a directory that only Mu's user can write, where opened files are linked; the service clears it when
 * it starts.
 */
export function createLocalFiles({
  platform = process.platform,
  home = homedir(),
  run = execFile,
  stagingDir,
  now = Date.now,
  link = linkSync,
}) {
  // `open` and Finder exist on macOS only. On another system Mu would have to guess at a desktop's opener, and a
  // wrong guess runs the wrong program, so the dashboard offers no file chips there.
  const supported = platform === 'darwin';

  const check = (input) => {
    if (!Array.isArray(input.paths) || input.paths.length > MAX_CHECKED_PATHS)
      throw bad(`paths must be an array of at most ${MAX_CHECKED_PATHS} paths`);
    if (!supported) return { supported, files: [] };
    const files = input.paths.map((path) => {
      try {
        const { real: _real, ...file } = inspectLocalPath(path, home);
        return file;
      } catch (error) {
        // A path the viewer cannot use, or that is no path at all, stays plain text.
        if (error.status >= 400 && error.status < 500) return null;
        throw error;
      }
    });
    return { supported, files };
  };

  // `open` resolves its argument by name some tens of milliseconds after it starts, and Launch Services runs an
  // application that the name then points to. Anything that another process can rename or replace in that time is
  // therefore not judged once and opened by its path:
  // - A file is hard-linked into a directory of Mu's own, and the link is judged and opened. The link names the
  //   inode that was linked and no one else can rename it; the extension that picks the application is the one Mu
  //   chose. A file that cannot be linked (another volume) is not opened.
  // - A folder is not opened at all. Finder shows it when the first item in it is revealed, and revealing selects
  //   and never runs anything, whatever the path has become.
  const prune = () => {
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(stagingDir)) {
      const staged = join(stagingDir, entry);
      if (now() - lstatSync(staged).mtimeMs > STAGED_MS) rmSync(staged, { recursive: true, force: true });
    }
  };
  if (supported) {
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  }

  const stage = (file) => {
    prune();
    const directory = join(stagingDir, randomUUID());
    mkdirSync(directory, { mode: 0o700 });
    const staged = join(directory, basename(file.real));
    const refuse = (why) => {
      rmSync(directory, { recursive: true, force: true });
      throw bad(`Mu cannot open ${file.path} safely: ${why}. Reveal it in Finder instead.`, 409);
    };
    try {
      link(file.real, staged);
    } catch (error) {
      refuse(`it cannot be linked (${error.code})`);
    }
    const stat = lstatSync(staged);
    if (!stat.isFile() || stat.mode & 0o111 || !OPENABLE_EXTENSIONS.has(extname(staged).toLowerCase()))
      refuse('it changed while it was checked');
    return staged;
  };

  const firstItem = (directory) => {
    const handle = opendirSync(directory);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync())
        if (!entry.name.startsWith('.')) return join(directory, entry.name);
      return null;
    } finally {
      handle.closeSync();
    }
  };

  const open = async (input) => {
    if (!supported) throw bad('Opening local files is available on macOS only', 501);
    if (input.action !== 'open' && input.action !== 'reveal') throw bad('action must be open or reveal');
    const file = inspectLocalPath(input.path, home);
    if (input.action === 'open' && !file.openable)
      throw bad(`Mu does not open ${file.path}: ${file.reason}. Reveal it in Finder instead.`, 403);
    // The path is absolute, so it cannot read as an option; the `--` states that to `open` as well. No shell reads it.
    let args;
    if (input.action === 'reveal') args = ['-R', '--', file.real];
    else if (file.kind === 'file') args = ['--', stage(file)];
    else args = ['-R', '--', firstItem(file.real) ?? file.real];
    await new Promise((resolve, reject) => {
      run(OPEN, args, { timeout: OPEN_TIMEOUT_MS }, (error, _stdout, stderr) => {
        if (error) reject(bad(`open failed for ${file.path}: ${String(stderr || error.message).trim()}`, 502));
        else resolve(undefined);
      });
    });
    return { ok: true, action: input.action, path: file.path };
  };

  return {
    /**
     * @param {{ request: any, response: any, pathname: string, body: (request: any) => Promise<any>, send: (response: any, status: number, value: unknown) => void, userOnly: (request: any, what: string) => void }} context
     */
    async handle({ request, response, pathname, body, send, userOnly }) {
      if (pathname !== '/api/local-files/check' && pathname !== '/api/local-files/open') return false;
      if (request.method !== 'POST') throw bad('Use POST', 405);
      userOnly(request, 'opens local files');
      // The dashboard sends its origin on every request. A script, the CLI or another page does not pass for it:
      // opening a file is a click on a page of the user's, never a command.
      if (request.headers.origin === undefined) throw bad('Only the dashboard opens local files', 403);
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin') throw bad('Only the dashboard opens local files', 403);
      const input = await body(request);
      send(response, 200, pathname === '/api/local-files/check' ? check(input) : await open(input));
      return true;
    },
  };
}
