// The files and folders that a chat message names by path, which the dashboard shows as chips that open the item or
// reveal it in Finder. The endpoints run a local command on a click in a browser, so every decision here is made on
// the server and refuses by default. See "Local file links" in docs/architecture.md.
import { execFile } from 'node:child_process';
import { mkdir, opendir, realpath, rm, stat as statPath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, normalize } from 'node:path';
import { httpError as bad } from './http-error.mjs';

const OPEN = '/usr/bin/open';
const OSASCRIPT = '/usr/bin/osascript';
const MAX_PATH_LENGTH = 4096;
const MAX_CHECKED_PATHS = 50;
const OPEN_TIMEOUT_MS = 10_000;
// A path on an automounted or network volume can take seconds to resolve, and a message can name thousands. The check
// answers within this time and asks the file system for this many paths at once; the paths it did not reach stay text.
const CHECK_BUDGET_MS = 2000;
const CHECK_CONCURRENCY = 2;
// Applications that run a document they are asked to open when it is executable. A user may set one of them as the
// default of a type, and Mu then offers that type for reveal only.
const RUNNER_APPLICATIONS = new Set([
  'Terminal.app',
  'iTerm.app',
  'Script Editor.app',
  'Automator.app',
  'Shortcuts.app',
]);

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
 * Resolves what a client named and decides what may be done with it. The file system answers asynchronously: a path on
 * a network or automounted volume can stall for seconds, and the service must go on serving meanwhile.
 * @param {unknown} input
 * @param {string} home
 * @returns {Promise<LocalFile & { real: string }>}
 */
export async function inspectLocalPath(input, home) {
  if (typeof input !== 'string' || !input) throw bad('path must be a non-empty string');
  if (input.length > MAX_PATH_LENGTH) throw bad(`path is longer than ${MAX_PATH_LENGTH} characters`);
  // Control characters, and the format characters that reorder or hide text (right-to-left overrides, zero-width
  // marks), which could make a chip's name look like another type of file.
  if (/[\p{Cc}\p{Cf}]/u.test(input)) throw bad('path must not contain control or formatting characters');
  let path;
  if (input.startsWith('~/')) path = join(home, input.slice(2));
  else if (input.startsWith('/')) path = normalize(input);
  else throw bad('path must be absolute or start with ~/');
  let real;
  let stat;
  try {
    real = await realpath(path);
    stat = await statPath(real);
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

const DEFAULT_APPLICATION_SCRIPT =
  'ObjC.import("AppKit"); function run(argv) { const url = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(argv[0])); return url.isNil() ? "" : ObjC.unwrap(url.path); }';

/**
 * The application that Launch Services opens a file of this type with, for a file that has nothing but its name: a
 * probe that Mu made. The answer for a file of someone else's can differ, because a file may carry its own binding to
 * an application in an extended attribute.
 * @param {string} probe
 * @returns {Promise<string | null>}
 */
export function defaultApplication(probe) {
  return new Promise((resolve, reject) => {
    execFile(
      OSASCRIPT,
      ['-l', 'JavaScript', '-e', DEFAULT_APPLICATION_SCRIPT, probe],
      { timeout: OPEN_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error)
          return reject(bad(`Could not ask macOS for the application of ${probe}: ${stderr || error.message}`, 502));
        resolve(stdout.trim() || null);
      },
    );
  });
}

/**
 * @param {{ platform?: string, home?: string, run?: RunOpen, probeDir: string, defaultApp?: typeof defaultApplication, inspect?: typeof inspectLocalPath, checkBudgetMs?: number }} options
 * `probeDir` is a directory of Mu's own for the probes that tell the default application of a type.
 */
export function createLocalFiles({
  platform = process.platform,
  home = homedir(),
  run = execFile,
  probeDir,
  defaultApp = defaultApplication,
  inspect = inspectLocalPath,
  checkBudgetMs = CHECK_BUDGET_MS,
}) {
  // `open` and Finder exist on macOS only. On another system Mu would have to guess at a desktop's opener, and a
  // wrong guess runs the wrong program, so the dashboard offers no file chips there.
  const supported = platform === 'darwin';
  const ready = supported
    ? rm(probeDir, { recursive: true, force: true }).then(() => mkdir(probeDir, { recursive: true, mode: 0o700 }))
    : Promise.resolve();

  let running = 0;
  /** @type {(() => void)[]} */
  const queue = [];
  // Resolving a path is a call into the file system, and the thread pool that serves it is shared with the rest of the
  // service, so only a few run at a time, across all requests.
  const limited = async (task) => {
    if (running >= CHECK_CONCURRENCY) await new Promise((resolve) => queue.push(() => resolve(undefined)));
    running += 1;
    try {
      return await task();
    } finally {
      running -= 1;
      queue.shift()?.();
    }
  };

  const check = async (input) => {
    if (!Array.isArray(input.paths) || input.paths.length > MAX_CHECKED_PATHS)
      throw bad(`paths must be an array of at most ${MAX_CHECKED_PATHS} paths`);
    if (!supported) return { supported, files: [] };
    const files = input.paths.map(() => null);
    const inspections = input.paths.map((path, index) =>
      limited(async () => {
        try {
          const { real: _real, ...file } = await inspect(path, home);
          files[index] = file;
        } catch (error) {
          // A path the viewer cannot use, or that is no path at all, stays plain text.
          if (!(error.status >= 400 && error.status < 500)) throw error;
        }
      }),
    );
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const expired = new Promise((resolve) => {
      timer = setTimeout(resolve, checkBudgetMs);
    });
    try {
      await Promise.race([Promise.all(inspections), expired]);
    } finally {
      clearTimeout(timer);
      // A path that is still being resolved stays text, and its late failure is not an error of this request.
      for (const inspection of inspections) inspection.catch(() => {});
    }
    return { supported, files: [...files] };
  };

  // `open` resolves its argument by name some tens of milliseconds after it starts, and Launch Services decides the
  // application at that moment, from the file's own extended attributes as well as its name, and runs an application
  // that the name has come to point to. Anything that another process can rename, replace or annotate in that time must
  // not choose what runs:
  // - A file is opened with `open -a APPLICATION`, the application that the type has by default (read for a probe of
  //   Mu's own, not for the file). With an explicit application, a replaced path is a document for it and nothing else,
  //   whatever the file's own binding or mode says (measured on macOS). A type with no application, or one that runs
  //   documents, is not opened.
  // - A folder is not opened at all. Finder shows it when the first item in it is revealed, and revealing selects
  //   and never runs anything, whatever the path has become.
  const applicationOf = async (file) => {
    const extension = extname(basename(file.real)).toLowerCase();
    await ready;
    const probe = join(probeDir, `probe${extension}`);
    await writeFile(probe, '', { flag: 'a', mode: 0o600 });
    const application = await defaultApp(probe);
    const refuse = (why) => {
      throw bad(`Mu cannot open ${file.path}: ${why}. Reveal it in Finder instead.`, 409);
    };
    if (!application) refuse(`no application is set to open ${extension} files`);
    if (!application.startsWith('/') || !application.endsWith('.app')) refuse('macOS named no application for it');
    if (RUNNER_APPLICATIONS.has(basename(application))) refuse(`${basename(application)} would run it`);
    return application;
  };

  // The loop closes the directory when it ends and when it returns early.
  const firstItem = async (directory) => {
    for await (const entry of await opendir(directory))
      if (!entry.name.startsWith('.')) return join(directory, entry.name);
    return null;
  };

  const open = async (input) => {
    if (!supported) throw bad('Opening local files is available on macOS only', 501);
    if (input.action !== 'open' && input.action !== 'reveal') throw bad('action must be open or reveal');
    const file = await inspect(input.path, home);
    if (input.action === 'open' && !file.openable)
      throw bad(`Mu does not open ${file.path}: ${file.reason}. Reveal it in Finder instead.`, 403);
    // The path is absolute, so it cannot read as an option; the `--` states that to `open` as well. No shell reads it.
    let args;
    if (input.action === 'reveal') args = ['-R', '--', file.real];
    else if (file.kind === 'file') args = ['-a', await applicationOf(file), '--', file.real];
    else args = ['-R', '--', (await firstItem(file.real)) ?? file.real];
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
      // The dashboard sends its origin on every request, and the service has already refused an origin that is not its
      // own. This keeps the CLI and a script from opening a file by accident; it is no boundary against a client that
      // holds the user credential, which can send any origin and already has the user's full authority.
      if (!request.headers.origin) throw bad('Only the dashboard opens local files', 403);
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin') throw bad('Only the dashboard opens local files', 403);
      const input = await body(request);
      send(response, 200, pathname === '/api/local-files/check' ? await check(input) : await open(input));
      return true;
    },
  };
}
