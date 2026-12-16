// What the tests that drive Google Chrome share: waiting for the page, a chat that talks to nobody, a connection to the
// DevTools protocol and a browser process that is stopped with the test. CHROME names the browser binary.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { freePort } from '../isolation.mjs';
import { until as waitFor } from '../wait.mjs';

export const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits for what the page does on its own time: loading modules, drawing diagrams, receiving a change.
export async function until(what, probe, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(
        `Timed out waiting for ${what}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}`,
      );
    await sleep(50);
  }
}

export class FakeChat extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.state = { connected: true };
  }
  async start() {}
  async connect() {}
  close() {}
  async syncConversation() {}
  async send(from, text, conversationId, meta = {}) {
    return this.options.onMessage(meta.transportId ?? crypto.randomUUID(), from, text, conversationId, meta);
  }
}

// The browser's exit is reported by a separate event, which can come a moment after the connection broke.
async function whyGone(failure, fallback) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const gone = failure();
    if (gone) return gone;
    await sleep(100);
  }
  return fallback;
}

const ANSWER_LIMIT = 60_000;

// `failure` returns the error to throw once the browser is known to be gone. Until then the port is polled for as long
// as the browser takes to open it: a cold start on a loaded runner can outlast any number of tries chosen here, and a
// browser that never opens it is caught by the test's own timeout, while waitFor() says on stderr what it waits for. A
// connection that breaks while opening would say nothing of why, so that too asks `failure`.
export async function cdp(port, failure = () => undefined) {
  let debuggerUrl = '';
  /** @type {unknown} */
  let last;
  await waitFor(
    async () => {
      try {
        debuggerUrl = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl;
        return true;
      } catch (error) {
        const gone = failure();
        if (gone) throw gone;
        last = error;
        return false;
      }
    },
    () => `the DevTools port ${port} of the browser; last: ${last instanceof Error ? last.message : String(last)}`,
    { intervalMs: 100 },
  );
  const socket = new WebSocket(debuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = () => {
      socket.onerror = socket.onclose = null;
      resolve(undefined);
    };
    socket.onerror = socket.onclose = (event) => {
      whyGone(failure, new Error(`The DevTools connection failed to open: ${event.type}`)).then(reject, reject);
    };
  });
  let next = 0;
  const pending = new Map();
  const listeners = [];
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    } else for (const listener of listeners) listener(message);
  };
  // Without a deadline, a call that the browser never answers leaves the test to its own time limit, which says nothing
  // of the call that hung.
  const send = (method, params = {}, sessionId = undefined) => {
    next += 1;
    const id = next;
    socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The browser did not answer ${method} within ${ANSWER_LIMIT / 1000} s`));
      }, ANSWER_LIMIT);
      pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  };
  return {
    send,
    on: (listener) => listeners.push(listener),
    close: () => socket.close(),
  };
}

const STDERR_TAIL = 600;

// A browser that exits before DevTools answers has crashed or been refused at launch. The usual refuser is the sandbox of
// an agent: Chrome needs system services at start (LaunchServices, the window server), a Codex agent's Seatbelt profile
// does not allow them, and Chrome aborts in _RegisterApplication. Asking Codex to run the command outside its sandbox
// does not lift this, because Mu's profile has deny entries and the command stays under Seatbelt. A skip would read as a
// pass, so the failure names the cause and what to do instead.
function earlyExit(chrome, { code, signal, stderr, elapsed }) {
  const how = signal ? `signal ${signal}` : `code ${code}`;
  const output = stderr.trim();
  return new Error(
    [
      `${chrome} exited (${how}) ${elapsed} ms after it started, before DevTools answered.`,
      "A sandbox that blocks the system services Chrome needs at launch, such as a Codex agent's, is a likely cause.",
      'Asking for escalation does not help: the command still runs under the sandbox. Run the browser check outside an',
      'agent sandbox: from a Claude worker or from your own shell (see docs/development.md).',
      output ? `Chrome's last output:\n${output.slice(-STDERR_TAIL)}` : "Chrome's output was empty.",
    ].join(' '),
  );
}

const GROUP_EXIT_TIMEOUT = 5000;

// Kills the process group of the browser and returns once no process of it is left. A SIGKILL only marks its targets:
// a helper inside a system call finishes the call first, so a profile deleted right after the signal can be written
// again, as it was on a busy runner. Until the group is gone, kill answers success or, on macOS while its last
// processes exit, EPERM. The signal goes out again on each poll, so a process forked as the first one arrived dies too.
async function stopGroup(child) {
  // A browser that failed to start has no process, hence no group.
  if (!child.pid) return;
  const deadline = Date.now() + GROUP_EXIT_TIMEOUT;
  let answer = 'success';
  while (Date.now() < deadline) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code === 'ESRCH') return;
      if (error.code !== 'EPERM') throw error;
      answer = 'EPERM';
    }
    await sleep(5);
  }
  throw new Error(
    `The process group of the browser (${child.pid}) still answered kill with ${answer} ${GROUP_EXIT_TIMEOUT} ms after SIGKILL`,
  );
}

// Starts a headless browser with a throwaway profile, and returns the connection to it. `chrome` names the binary; `args` are further switches.
export async function startBrowser(t, { chrome: binary = CHROME, args = [] } = {}) {
  assert.ok(existsSync(binary), `No browser at ${binary}; set CHROME to the binary of Google Chrome or Chromium`);
  const debugPort = await freePort();
  const profile = await mkdtemp(join(tmpdir(), 'mu-chrome-'));
  const started = Date.now();
  const chrome = spawn(
    binary,
    [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1500,1000',
      // The checks expect motion unless they emulate the wish for less; without this, a system set to reduce motion, as
      // GitHub's macOS runners are, makes the browser report it to every page. Emulation still overrides the switch.
      '--force-prefers-no-reduced-motion',
      ...args,
      'about:blank',
    ],
    // Its own process group, so that the whole tree can be stopped: Chrome's helpers write to the profile too.
    { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  let stderr = '';
  chrome.stderr.setEncoding('utf8');
  chrome.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });
  /** @type {Error | undefined} */
  let failure;
  chrome.once('error', (error) => {
    failure = new Error(`${binary} did not start: ${error.message}`);
  });
  // Not 'close': that waits for every process that holds the stderr pipe, and Chrome's helpers can outlive it.
  // A browser that could not be started has no exit to wait for.
  const exited = new Promise((resolve) => {
    chrome.once('exit', resolve);
    chrome.once('error', resolve);
  });
  chrome.once('exit', (code, signal) => {
    failure ??= earlyExit(binary, { code, signal, stderr, elapsed: Date.now() - started });
  });
  t.after(async () => {
    // Killing only Chrome leaves its helpers (GPU, network, renderers) writing to the profile while it is deleted: the
    // deletion fails with ENOTEMPTY, or the profile comes back after it. It goes once the whole group is gone.
    const stopped = stopGroup(chrome);
    // A helper that outlives Chrome would keep the pipe, and with it the test file, open.
    chrome.stderr.destroy();
    await exited;
    await stopped;
    await rm(profile, { recursive: true });
  });
  const browser = await cdp(debugPort, () => failure);
  t.after(() => browser.close());
  return browser;
}

/**
 * How a message looks after its tint settled: the background of its box and the box itself, which the tint must not
 * move, and the row that holds it, whose place the neighbors depend on.
 * @param {(expression: string) => Promise<any>} evaluate Runs an expression in the page.
 * @param {string} row The selector of the message's row.
 */
export const messageTint = (evaluate, row) =>
  evaluate(`(() => {
    const rowElement = document.querySelector(${JSON.stringify(row)});
    const main = rowElement.querySelector('.message-main');
    // The tint fades in and out, and a transition advances with the frames the browser draws, not with the clock: a
    // runner that draws none for a while leaves the start color in place however long the check waits. Finishing the
    // fade reads the color it ends in.
    for (const animation of main.getAnimations()) animation.finish();
    const rect = (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    };
    return { background: getComputedStyle(main).backgroundColor, box: rect(main), row: rect(rowElement) };
  })()`);
