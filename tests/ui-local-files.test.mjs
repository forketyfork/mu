import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, initialState, message, settle } from './ui-fixture.mjs';

const VIDEO = '/Users/x/proj/.tmp/demo/final/auto-merge-demo-music.mp4';
const FOLDER = '/Users/x/proj/.tmp/demo/final';
const SCRIPT = '/Users/x/proj/run.sh';
const known = {
  [VIDEO]: { path: VIDEO, kind: 'file', openable: true },
  [FOLDER]: { path: FOLDER, kind: 'directory', openable: true },
  [SCRIPT]: { path: SCRIPT, kind: 'file', openable: false, reason: 'it is executable' },
  '/Users/x/dev/notes.txt': { path: '/Users/x/dev/notes.txt', kind: 'file', openable: true },
};

const json = (status, body) => Response.json(body, { status });

// The service side: it knows the paths above and records the clicks.
function service({ supported = true, openStatus = 200, checkStatus = 200 } = {}) {
  const calls = { checks: [], opens: [] };
  const route = (path, options) => {
    if (path === '/api/local-files/check') {
      const { paths } = JSON.parse(options.body);
      calls.checks.push(paths);
      if (checkStatus !== 200) return json(checkStatus, { error: 'check broke' });
      return json(200, {
        supported,
        files: supported ? paths.map((item) => known[item.replace(/^~\//, '/Users/x/dev/')] ?? null) : [],
      });
    }
    if (path === '/api/local-files/open') {
      calls.opens.push(JSON.parse(options.body));
      return json(openStatus, openStatus === 200 ? { ok: true } : { error: 'Mu does not open it' });
    }
    return null;
  };
  return { calls, route };
}

const withText = (text) => {
  const state = initialState();
  state.messages = [message(1), { ...message(2), text }];
  return state;
};
const body = ($) => $('#messages .message:last-child .message-text');

test('a path that exists renders as its name and a lens; the full path is the tooltip', async (t) => {
  const { calls, route } = service();
  const { $ } = await fixture(t, { initial: withText(`Video: ${VIDEO}, folder \`${FOLDER}\`.`), route });
  await settle();
  const chips = [...body($).querySelectorAll('.local-file')];
  assert.equal(chips.length, 2);
  assert.deepEqual(
    chips.map((chip) => chip.querySelector('.local-file-name').textContent),
    ['auto-merge-demo-music.mp4', 'final'],
  );
  assert.equal(chips[0].querySelector('.local-file-name').title, VIDEO);
  assert.equal(chips[0].querySelector('.local-file-reveal').textContent, '🔎');
  assert.match(chips[0].querySelector('.local-file-reveal').title, new RegExp(VIDEO));
  assert.equal(body($).textContent.replace(/\s+/g, ' ').trim(), 'Video: auto-merge-demo-music.mp4🔎, folder final🔎.');
  assert.deepEqual(
    calls.checks.map((paths) => paths.sort()),
    [[FOLDER, VIDEO]],
    'one request for the paths of the render',
  );
});

test('the name opens the item and the lens reveals it', async (t) => {
  const { calls, route } = service();
  const { $, click } = await fixture(t, { initial: withText(`Video: ${VIDEO}`), route });
  await settle();
  click('#messages .local-file-name');
  await settle();
  click('#messages .local-file-reveal');
  await settle();
  assert.deepEqual(calls.opens, [
    { path: VIDEO, action: 'open' },
    { path: VIDEO, action: 'reveal' },
  ]);
  assert.equal($('#chat-error').hidden, true);
});

test('an item that Mu will not open offers the lens only', async (t) => {
  const { calls, route } = service();
  const { $, click } = await fixture(t, { initial: withText(`Run ${SCRIPT}`), route });
  await settle();
  assert.equal($('#messages .local-file-name').tagName, 'SPAN');
  assert.match($('#messages .local-file-name').title, /Mu does not open it: it is executable/);
  click('#messages .local-file-name');
  assert.deepEqual(calls.opens, []);
  click('#messages .local-file-reveal');
  await settle();
  assert.deepEqual(calls.opens, [{ path: SCRIPT, action: 'reveal' }]);
});

test('text that only looks like a path, fenced code, links and URLs stay as they are', async (t) => {
  const { calls, route } = service();
  const text = [
    `Not there: /api/state, \`/missing/thing\` and /start.`,
    'URL https://example.com/Users/x/dev/notes.txt and [link](/Users/x/dev/notes.txt).',
    'and/or a/b/c.txt file:///Users/x/dev/notes.txt',
    '```',
    '/Users/x/dev/notes.txt',
    '```',
    '`cat /Users/x/dev/notes.txt`',
  ].join('\n\n');
  const { $ } = await fixture(t, { initial: withText(text), route });
  await settle();
  assert.equal(body($).querySelectorAll('.local-file').length, 0);
  assert.equal(body($).querySelectorAll('.local-file-pending').length, 0, 'no placeholder is left behind');
  assert.deepEqual(
    [...body($).querySelectorAll('code')].map((code) => code.textContent.trim()),
    ['/missing/thing', '/Users/x/dev/notes.txt', 'cat /Users/x/dev/notes.txt'],
    'code stays code',
  );
  assert.match(body($).textContent, /Not there: \/api\/state, \/missing\/thing and \/start\./);
  assert.match(body($).textContent, /and\/or a\/b\/c\.txt file:\/\/\/Users/);
  assert.deepEqual(calls.checks.flat().sort(), ['/api/state', '/missing/thing', '/start']);
});

test('a ~/ path shows the name of the path the service expanded it to', async (t) => {
  const { route } = service();
  const { $ } = await fixture(t, { initial: withText('See ~/notes.txt:12 please'), route });
  await settle();
  assert.equal($('#messages .local-file-name').textContent, 'notes.txt');
  assert.equal($('#messages .local-file-name').title, '/Users/x/dev/notes.txt');
  assert.equal(body($).textContent.replace(/\s+/g, ' ').trim(), 'See notes.txt🔎:12 please');
});

test('on a system without Finder, and when the check fails, the text stays and no chip appears', async (t) => {
  const unsupported = service({ supported: false });
  const first = await fixture(t, { initial: withText(`Video: ${VIDEO}`), route: unsupported.route });
  await settle();
  assert.equal(body(first.$).querySelectorAll('.local-file, .local-file-pending').length, 0);
  assert.match(body(first.$).textContent, new RegExp(VIDEO));

  const broken = service({ checkStatus: 500 });
  const second = await fixture(t, { initial: withText(`Video: ${VIDEO}`), route: broken.route });
  await settle();
  assert.equal(body(second.$).querySelectorAll('.local-file, .local-file-pending').length, 0);
  assert.match(body(second.$).textContent, new RegExp(VIDEO));
  assert.match(second.$('#chat-error').textContent, /Could not check the file paths.*check broke/);
});

test('a refused click shows the reason in the chat', async (t) => {
  const { route } = service({ openStatus: 403 });
  const { $, click } = await fixture(t, { initial: withText(`Video: ${VIDEO}`), route });
  await settle();
  click('#messages .local-file-name');
  await settle();
  assert.match($('#chat-error').textContent, /Could not open auto-merge-demo-music\.mp4: Mu does not open it/);
});

test('only the first paths of a message are looked up, so that one message cannot flood the service', async (t) => {
  const { calls, route } = service();
  const paths = Array.from({ length: 30 }, (_, index) => `/tmp/file-${index}.txt`);
  const { $ } = await fixture(t, { initial: withText(paths.join(' ')), route });
  await settle();
  assert.equal(calls.checks.flat().length, 20);
  assert.equal(body($).querySelectorAll('.local-file-pending').length, 0);
  assert.match(body($).textContent.trim(), /\/tmp\/file-29\.txt$/);
});
