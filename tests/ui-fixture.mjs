import { createPullsView } from '../public/pulls-view.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import createDOMPurify from 'dompurify';
import * as model from '../public/model.js';
import { decorateMarkdown, sanitizeMarkdown } from '../public/markdown-core.js';
import { createMotion, stateChanges, themeValue } from '../public/motion.js';
import * as tools from '../public/tools.js';
import * as picker from '../public/picker.js';
import { createMentionAutocomplete } from '../public/mention-autocomplete.js';
import { createVisualsView } from '../public/visuals-view.js';
import { createAttachments } from '../public/attachments.js';
import { createComposerFiles, createMessageImages } from '../public/images.js';
import { createMessageFiles } from '../public/files.js';
import { createLocalFileLinks } from '../public/local-files.js';
import { createMessageContexts } from '../public/message-context.js';
import { createEvalsView } from '../public/evals-view.js';
import { createWorkspace } from '../public/workspace.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const themes = await readFile(new URL('../public/themes.js', import.meta.url), 'utf8');
export const createdAt = '2026-11-04T10:00:00Z';
export const message = (id, conversationId = 'dm-lead') => ({
  id,
  conversationId,
  from: 'lead',
  text: `Message ${id}`,
  mentions: [],
  createdAt,
});
export const initialState = () => ({
  agents: [
    { id: 'lead', role: 'lead', adapter: 'manual', status: 'idle', task: 'Coordinate', cwd: '/project', createdAt },
  ],
  tasks: [
    {
      id: 'task-a',
      title: 'Review changes',
      status: 'active',
      agentIds: ['lead'],
      retiredAgentIds: [],
      conversationId: 'room-a',
      createdAt,
    },
  ],
  conversations: [
    { id: 'dm-lead', kind: 'direct', members: ['user', 'lead'] },
    { id: 'room-a', name: 'Review changes', kind: 'room', members: ['user', 'lead'] },
  ],
  messages: [message(1), message(2, 'room-a')],
  transport: { connected: true },
  adapters: ['manual'],
});

const lastMessageIds = (messages) => {
  const ids = {};
  for (const message of messages) ids[message.conversationId] = Math.max(ids[message.conversationId] ?? 0, message.id);
  return ids;
};

// The snapshot that Mu's event stream starts with, for a workspace given in the shape of GET /api/state.
export function snapshotOf(full, seq = 0) {
  return {
    epoch: 'fixture0',
    seq,
    ...Object.fromEntries(model.recordKinds.map((kind) => [kind, full[kind] ?? []])),
    lastMessageIds: lastMessageIds(full.messages ?? []),
    transport: full.transport,
    adapters: full.adapters,
  };
}

// The changes of one stream batch that turn one workspace into the next, as Mu's stream sends them: whole records that
// differ, null for removed records, and new messages.
export function changesBetween(previous, next) {
  const changes = [];
  for (const kind of model.recordKinds) {
    const before = new Map((previous[kind] ?? []).map((item) => [item.id, JSON.stringify(item)]));
    const after = next[kind] ?? [];
    const present = new Set(after.map((item) => item.id));
    for (const id of before.keys()) if (!present.has(id)) changes.push({ kind, id, value: null });
    for (const item of after)
      if (before.get(item.id) !== JSON.stringify(item)) changes.push({ kind, id: item.id, value: item });
  }
  const known = new Set((previous.messages ?? []).map((message) => message.id));
  for (const message of next.messages ?? [])
    if (!known.has(message.id)) changes.push({ kind: 'messages', id: String(message.id), value: message });
  if (JSON.stringify(previous.transport) !== JSON.stringify(next.transport))
    changes.push({ kind: 'transport', value: next.transport });
  return changes;
}

const reply = (status, body) => ({ ok: status < 400, status, json: async () => structuredClone(body) });

// Answers the history requests of the dashboard from a workspace in the shape of GET /api/state.
export function historyReply(full, path) {
  const url = new URL(path, 'http://localhost');
  const single = /^\/api\/messages\/(\d+)$/.exec(url.pathname);
  if (single) {
    const message = full.messages.find((item) => item.id === Number(single[1]));
    return message ? reply(200, message) : reply(404, { error: `Unknown message ${single[1]}` });
  }
  const history = /^\/api\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
  if (!history) return null;
  const limit = Number(url.searchParams.get('limit') ?? 300);
  const before = Number(url.searchParams.get('before') ?? Infinity);
  const after = Number(url.searchParams.get('after') ?? -1);
  const messages = full.messages.filter(
    (message) => message.conversationId === decodeURIComponent(history[1]) && message.id < before && message.id > after,
  );
  return reply(200, { messages: url.searchParams.has('after') ? messages.slice(0, limit) : messages.slice(-limit) });
}

// Lets pending requests and the renders that follow them finish.
export async function settle() {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

// Runs the dashboard in JSDOM against a server state and a controllable event stream. `initial` and every `push` take
// the whole workspace in the shape of GET /api/state; the fixture sends it as Mu's stream would, a snapshot first and then
// the changes, and answers history requests from the workspace last pushed. `route` answers other requests first, such
// as those for the pictures of messages, with a Response; it returns null for the requests it leaves to the fixture.
export async function fixture(
  t,
  {
    reduced = false,
    hash = '',
    initial = initialState(),
    platform = '',
    storage = {},
    route = /** @type {(path: string, options: any) => Response | null} */ (() => null),
  } = {},
) {
  const { window } = new JSDOM(html, {
    url: `http://localhost/?token=${'b'.repeat(64)}${hash}`,
    runScripts: 'outside-only',
  });
  t.after(() => window.close());
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  const consoleErrors = [];
  window.console.error = (...parts) => consoleErrors.push(parts.join(' '));
  window.eval(themes);
  const preference = new window.EventTarget();
  preference.matches = reduced;
  const animations = [];
  const scrolls = [];
  window.CSS = {
    escape(value) {
      assert.match(value, /^[a-z0-9-]+$/);
      return value;
    },
  };
  window.Element.prototype.scrollIntoView = function (options) {
    scrolls.push({ element: this, options });
  };
  window.Element.prototype.animate = function (frames, options) {
    const animation = new window.EventTarget();
    animation.effect = { target: this };
    animation.id = options.id;
    animation.frames = frames;
    animation.cancel = () => {
      animation.cancelled = true;
      animation.dispatchEvent(new window.Event('cancel'));
    };
    animations.push(animation);
    return animation;
  };
  const widths = new Map();
  window.matchMedia = (query) => {
    if (!query.includes('width')) return preference;
    if (!widths.has(query)) widths.set(query, Object.assign(new window.EventTarget(), { matches: true }));
    return widths.get(query);
  };
  Object.defineProperty(window.navigator, 'platform', { value: platform });
  // JSDOM has no popover API; hiding one that is not open does nothing, as in a browser. A shown popover is marked, so a
  // test can tell, and displayed, as the browser displays an open one, so that its controls can take the focus.
  window.HTMLElement.prototype.hidePopover = function () {
    delete this.dataset.popoverOpen;
    this.style.removeProperty('display');
  };
  window.HTMLElement.prototype.showPopover = function () {
    this.dataset.popoverOpen = '';
    this.style.display = 'block';
  };
  let events;
  let current = structuredClone(initial);
  let seq = 0;
  const requests = [];
  const streams = [];
  const Target = /** @type {typeof EventTarget} */ (window.EventTarget);
  class FakeEventSource extends Target {
    static CLOSED = 2;
    readyState = 0;
    constructor(url) {
      super();
      events = this;
      streams.push(this);
      requests.push({ path: url, stream: true });
      // Like Mu, a stream that names no earlier batch starts with a snapshot.
      setImmediate(() => {
        if (this.readyState === 2) return;
        this.readyState = 1;
        this.dispatchEvent(new window.Event('open'));
        this.dispatchEvent(new window.MessageEvent('snapshot', { data: JSON.stringify(snapshotOf(current, seq)) }));
      });
    }
    close() {
      this.readyState = 2;
    }
  }
  window.EventSource = /** @type {any} */ (FakeEventSource);
  window.fetch = async (path, options) => {
    requests.push({ path, options });
    return route(path, options) ?? historyReply(current, path) ?? reply(200, initial);
  };
  // JSDOM has no blob: URLs. The fake ones name the blob they stand for until the page revokes them.
  /** @type {Map<string, Blob>} */
  const objectUrls = new Map();
  let objectUrlCount = 0;
  window.URL.createObjectURL = (blob) => {
    const url = `blob:http://localhost/${++objectUrlCount}`;
    objectUrls.set(url, blob);
    return url;
  };
  window.URL.revokeObjectURL = (url) => void objectUrls.delete(url);
  window.TextEncoder = TextEncoder;
  const purifier = createDOMPurify(window);
  // JSDOM has no module loader. Execute the application with its real module dependencies supplied here.
  Object.assign(window, model, tools, picker, {
    createMentionAutocomplete,
    stateChanges,
    themeValue,
    createMotion: () => createMotion(preference),
    createVisualsView,
    createAttachments,
    createMessageImages,
    createMessageFiles,
    createLocalFileLinks,
    createComposerFiles,
    createMessageContexts,
    createEvalsView,
    // JSDOM cannot observe visible hunks. Real highlighting runs in the browser suite.
    createPullsView: (options) =>
      createPullsView({ ...options, observeSyntax: () => ({ watch() {}, disconnect() {} }) }),
    createWorkspace,
    markdownElement(className, source, options) {
      const element = window.document.createElement('div');
      element.className = `markdown-body ${className}`;
      element.innerHTML = sanitizeMarkdown(source, { parse: marked.parse, sanitize: purifier.sanitize });
      decorateMarkdown(element, options);
      return element;
    },
  });
  window.eval(app.replace(/^import [^;]+;$/gm, ''));
  await settle();
  const $ = (selector) => window.document.querySelector(selector);
  assert.equal($('#page-error').hidden, true, $('#page-error').textContent);
  // A push that changes nothing sends no batch, as on Mu's stream.
  const push = (next) => {
    const changes = changesBetween(current, next);
    current = structuredClone(next);
    if (!changes.length) return;
    seq += 1;
    events.dispatchEvent(new window.MessageEvent('changes', { data: JSON.stringify({ seq, changes }) }));
  };
  return {
    window,
    $,
    preference,
    consoleErrors,
    animations,
    scrolls,
    requests,
    streams,
    objectUrls,
    push,
    settle,
    // Changes the workspace that history requests read, without sending a batch, as while the stream is down.
    serve(next) {
      current = structuredClone(next);
    },
    // Sends a batch as it is, for tests of the stream itself.
    send(event, data) {
      events.dispatchEvent(new window.MessageEvent(event, { data: JSON.stringify(data) }));
    },
    // What this browser's storage holds, to carry into the fixture of a reload.
    stored: () => Object.fromEntries(Object.entries(window.localStorage)),
    // Another tab of the same browser writes the storage; the browser tells this tab with a storage event.
    otherTab(key, value) {
      const oldValue = window.localStorage.getItem(key);
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
      window.dispatchEvent(
        new window.StorageEvent('storage', { key, oldValue, newValue: value, storageArea: window.localStorage }),
      );
    },
    click: (selector) => $(selector).click(),
    update(next) {
      push(next);
      assert.equal($('#page-error').hidden, true, $('#page-error').textContent);
    },
  };
}
