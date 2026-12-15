import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Chat } from '../src/chat.mjs';
import { Runner } from '../src/runner.mjs';
import { createApp, ROOT } from '../src/server.mjs';
import { main } from '../src/cli.mjs';
import { commandFor, muCommand, readTurn } from '../src/adapters.mjs';
import { CodexRollouts } from '../src/codex-rollout.mjs';
import { plainMessageText } from '../src/attachments.mjs';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_SIDE,
  checkImage,
  imagePlaceholder,
  sniffImage,
  validateImages,
} from '../src/images.mjs';
import { SVG_WITH_SCRIPT, gifImage, jpegHeader, pngImage, webpHeader } from './image-fixture.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { testIdentity, userHeaders } from './identity-fixture.mjs';
import {
  FAKE_PRIVATE_PATHS,
  freePort,
  listenLocal,
  macOSOnly,
  seatbeltSkip,
  shortTempDir,
  temporaryMuHome,
} from './isolation.mjs';
import { codexInstalled, mockProvider } from './codex-mock.mjs';
import { until } from './wait.mjs';

const RED = pngImage(3, 2);
const BLUE = pngImage(5, 4, { color: [20, 40, 220] });
const base64 = (bytes) => bytes.toString('base64');

const refused = (run, status, pattern) =>
  assert.throws(run, (/** @type {any} */ error) => error.status === status && pattern.test(error.message));

test('Mu reads the format and the size of a picture from its bytes, and refuses what it cannot show safely', () => {
  assert.deepEqual(sniffImage(RED), { type: 'image/png', animated: false, width: 3, height: 2 });
  assert.deepEqual(sniffImage(pngImage(2, 2, { animated: true })), {
    type: 'image/png',
    animated: true,
    width: 0,
    height: 0,
  });
  assert.deepEqual(sniffImage(jpegHeader(640, 480)), { type: 'image/jpeg', animated: false, width: 640, height: 480 });
  assert.deepEqual(sniffImage(gifImage(7, 9)), { type: 'image/gif', animated: false, width: 7, height: 9 });
  assert.equal(sniffImage(gifImage(7, 9, 2))?.animated, true);
  for (const kind of /** @type {const} */ (['VP8 ', 'VP8L', 'VP8X']))
    assert.deepEqual(sniffImage(webpHeader(kind, 300, 200)), {
      type: 'image/webp',
      animated: false,
      width: 300,
      height: 200,
    });
  assert.equal(sniffImage(webpHeader('VP8X', 300, 200, { animated: true }))?.animated, true);
  // A picture cut off before its size, and documents that only look like pictures by their name.
  assert.equal(sniffImage(RED.subarray(0, 20)), null);
  assert.equal(sniffImage(SVG_WITH_SCRIPT), null);
  assert.equal(sniffImage(Buffer.from('<!doctype html><img src=x onerror=alert(1)>')), null);
  assert.equal(sniffImage(Buffer.from('GIF89a')), null);

  assert.deepEqual(checkImage(RED, 'Image 1'), {
    type: 'image/png',
    width: 3,
    height: 2,
    bytes: RED.length,
    data: RED,
  });
  refused(() => checkImage(Buffer.alloc(0), 'Image 1'), 400, /Image 1 is empty/);
  refused(() => checkImage(SVG_WITH_SCRIPT, 'Image 2'), 400, /Image 2 is not a PNG, JPEG, GIF or WebP image/);
  refused(() => checkImage(gifImage(4, 4, 3), 'Image 1'), 400, /animated GIF; Mu takes still images/);
  refused(() => checkImage(pngImage(2, 2, { animated: true }), 'Image 1'), 400, /animated PNG/);
  refused(() => checkImage(jpegHeader(MAX_IMAGE_SIDE + 1, 10), 'Image 1'), 400, /8001×10 pixels; each side/);
  refused(() => checkImage(jpegHeader(10, 0), 'Image 1'), 400, /10×0 pixels/);
  const large = Buffer.concat([jpegHeader(10, 10), Buffer.alloc(MAX_IMAGE_BYTES)]);
  refused(() => checkImage(large, 'Image 1'), 413, /at most 8 MiB/);
  assert.equal(checkImage(jpegHeader(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE), 'Image 1').width, MAX_IMAGE_SIDE);
});

test('a request attaches one to four pictures as base64, and each refusal names the picture', () => {
  assert.deepEqual(
    validateImages([{ data: base64(RED) }, { data: base64(BLUE) }]).map(({ width, height }) => [width, height]),
    [
      [3, 2],
      [5, 4],
    ],
  );
  refused(() => validateImages([]), 400, /list of 1–4 images/);
  refused(() => validateImages(Array.from({ length: 5 }, () => ({ data: base64(RED) }))), 400, /1–4 images/);
  refused(() => validateImages({ data: base64(RED) }), 400, /list of 1–4/);
  refused(() => validateImages(['abc=']), 400, /Image 1 must be an object/);
  refused(() => validateImages([{ data: base64(RED), type: 'image/svg+xml' }]), 400, /Image 1 has no field "type"/);
  refused(() => validateImages([{ data: base64(RED) }, { data: 'not base64!' }]), 400, /Image 2 must carry its bytes/);
  refused(() => validateImages([{ data: base64(RED).slice(1) }]), 400, /must carry its bytes as base64/);
  refused(() => validateImages([{ data: base64(SVG_WITH_SCRIPT) }]), 400, /Image 1 is not a PNG/);
});

test('the store keeps the pictures apart from their message, which names only their type and size', async (t) => {
  const filename = join(await shortTempDir(t, 'images'), 'store.sqlite');
  let store = new Store(filename);
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  const images = [checkImage(RED, 'Image 1'), checkImage(BLUE, 'Image 2')];
  const message = store.addMessage('one', 'user', '@lead look', 'common', { images });
  const info = [
    { type: 'image/png', width: 3, height: 2, bytes: RED.length },
    { type: 'image/png', width: 5, height: 4, bytes: BLUE.length },
  ];
  assert.deepEqual(message.images, info);
  assert.equal(store.addMessage('two', 'user', '@lead plain').images, undefined);
  store.close();
  store = new Store(filename);
  assert.deepEqual(store.messageImage(message.id, 1), RED);
  assert.deepEqual(store.messageImage(message.id, 2), BLUE);
  assert.equal(store.messageImage(message.id, 3), null);
  assert.deepEqual(store.message(message.id).images, info);
  assert.deepEqual(store.inbox('lead')[0].images, info);
  // A message that IRC confirms twice is recorded once, with its pictures once.
  store.addMessage('one', 'user', '@lead look', 'common', { images });
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM message_images').get().count, 2);
  store.close();
});

test('the IRC line of a message with pictures carries a line for each, and Mu records the pictures', async () => {
  const lines = [];
  /** @type {any[]} */
  const recorded = [];
  const chat = new Chat({
    onMessage: (_id, from, text, conversationId, meta) => {
      recorded.push({ from, text, conversationId, meta });
      return { text };
    },
  });
  chat.state.connected = true;
  chat.syncConversation = async () => {};
  chat.getConversation = () => ({ id: 'common', kind: 'common', channel: '#mu', members: ['user'] });
  chat.getConversations = () => [chat.getConversation()];
  chat.connect = async () => ({
    say: (_channel, text, tags) => {
      lines.push(text);
      queueMicrotask(() => chat.receive({ nick: 'user', target: '#mu', tags, message: text }));
    },
  });
  const images = [checkImage(RED, 'Image 1'), checkImage(BLUE, 'Image 2')];
  await chat.send('user', 'Two shots.', 'common', { images });
  assert.equal(
    lines.join(''),
    `Two shots.↵[Image 1 of 2: PNG, 3×2, ${RED.length} B; open the message in the Mu dashboard to see it]↵[Image 2 of 2: PNG, 5×4, ${BLUE.length} B; open the message in the Mu dashboard to see it]`,
  );
  assert.deepEqual(recorded, [{ from: 'user', text: 'Two shots.', conversationId: 'common', meta: { images } }]);
  // With its ID, the line also names the command that saves the picture.
  assert.equal(
    plainMessageText({ id: 7, text: 'Hi', images: [images[0]] }),
    `Hi\n${imagePlaceholder({ id: 7 }, images[0], 1, 1)}`,
  );
  assert.match(imagePlaceholder({ id: 7 }, images[0], 1, 1), /save it with image --message 7 --index 1 --out FILE\]$/);
});

class FakeChat extends EventEmitter {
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
    return this.options.onMessage(crypto.randomUUID(), from, text, conversationId, meta);
  }
}

async function team(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'images-api'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
  });
  await app.start();
  t.after(() => app.close());
  const url = `http://127.0.0.1:${port}`;
  const as = (headers) => async (method, path, data) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const token = (id) => app.identity.issue(id);
  const agentAs = (id) => as({ 'Content-Type': 'application/json', Authorization: `Bearer ${token(id)}` });
  const user = as(userHeaders(app));
  const created = async (path, body) => assert.equal((await user('POST', path, body)).status, 201, path);
  await created('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  await created('/api/conversations', { kind: 'room', id: 'work', name: 'Work', from: 'lead', members: [] });
  for (const id of ['worker', 'outsider'])
    await created('/api/agents', { id, role: 'worker', adapter: 'manual', cwd: ROOT, task: '', from: 'lead' });
  assert.equal(
    (await user('POST', '/api/conversations/work/members', { members: ['worker'], from: 'lead' })).status,
    200,
  );
  return { app, url, token, user, worker: agentAs('worker'), outsider: agentAs('outsider') };
}

test('the user posts pictures with a message, and only members of its conversation fetch them, as exactly their type', async (t) => {
  const { app, url, token, user, worker, outsider } = await team(t);
  // The largest pictures fit in one request.
  const largest = Buffer.concat([jpegHeader(10, 10), Buffer.alloc(MAX_IMAGE_BYTES - jpegHeader(10, 10).length)]);
  const posted = await user('POST', '/api/messages', {
    conversationId: 'work',
    text: '@worker See these.',
    images: [{ data: base64(RED) }, ...Array.from({ length: 3 }, () => ({ data: base64(largest) }))],
  });
  assert.equal(posted.status, 201, JSON.stringify(posted.body).slice(0, 300));
  assert.deepEqual(
    posted.body.images.map(({ type, width, height, bytes }) => ({ type, width, height, bytes })),
    [
      { type: 'image/png', width: 3, height: 2, bytes: RED.length },
      ...Array.from({ length: 3 }, () => ({ type: 'image/jpeg', width: 10, height: 10, bytes: MAX_IMAGE_BYTES })),
    ],
  );
  assert.deepEqual(
    posted.body.images.map(({ name }) => name),
    ['Image 1.png', 'Image 2.jpg', 'Image 3.jpg', 'Image 4.jpg'],
  );
  assert.ok(posted.body.images.every(({ path }) => path.startsWith(join(app.identity.dataDir, 'uploads'))));
  const id = posted.body.id;

  const fetchImage = (path, headers = {}) => fetch(`${url}${path}`, { headers });
  const response = await fetchImage(`/api/messages/${id}/images/1`, { Authorization: `Bearer ${token('worker')}` });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), RED);
  assert.deepEqual(Object.fromEntries(response.headers), {
    ...Object.fromEntries(response.headers),
    'content-type': 'image/png',
    'content-length': String(RED.length),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
    'content-disposition': `inline; filename="mu-message-${id}-image-1.png"`,
    'cache-control': 'no-store',
  });
  const jpeg = await fetchImage(`/api/messages/${id}/images/4`, userHeaders(app));
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.equal((await jpeg.arrayBuffer()).byteLength, MAX_IMAGE_BYTES);

  // Without a credential, outside the conversation, or past the last picture, there is no picture.
  assert.equal((await fetchImage(`/api/messages/${id}/images/1`)).status, 401);
  const outside = await fetchImage(`/api/messages/${id}/images/1`, { Authorization: `Bearer ${token('outsider')}` });
  assert.deepEqual([outside.status, await outside.json()], [404, { error: `Unknown message ${id}` }]);
  const past = await fetchImage(`/api/messages/${id}/images/5`, userHeaders(app));
  assert.deepEqual([past.status, await past.json()], [404, { error: `Message ${id} has no image 5` }]);
  assert.equal((await fetchImage(`/api/messages/${id}/images/0`, userHeaders(app))).status, 404);

  // The state, the history and the inbox name the pictures and never carry their bytes.
  const history = await worker('GET', '/api/conversations/work/messages');
  assert.deepEqual(history.body.messages.find((message) => message.id === id).images, posted.body.images);
  for (const body of [
    history.body,
    (await user('GET', '/api/state')).body,
    (await worker('GET', '/api/agents/worker/inbox')).body,
  ])
    assert.ok(!JSON.stringify(body).includes(base64(RED)));

  // An agent attaches pictures too, and a refused picture posts nothing.
  const fromAgent = await worker('POST', '/api/messages', {
    conversationId: 'work',
    text: '@lead Here is the chart.',
    images: [{ data: base64(BLUE) }],
  });
  assert.equal(fromAgent.status, 201);
  assert.equal((await outsider('POST', '/api/messages', { conversationId: 'work', text: 'x' })).status, 403);
  const before = app.store.messages(1000).length;
  for (const [images, pattern] of /** @type {[object[], RegExp][]} */ ([
    [[{ data: base64(SVG_WITH_SCRIPT) }], /Image 1 is not a PNG, JPEG, GIF or WebP image/],
    [[{ data: base64(RED) }, { data: base64(gifImage(2, 2, 2)) }], /Image 2 is an animated GIF/],
    [Array.from({ length: 5 }, () => ({ data: base64(RED) })), /1–4 images/],
  ])) {
    const result = await user('POST', '/api/messages', { conversationId: 'work', text: 'Refused.', images });
    assert.equal(result.status, 400);
    assert.match(result.body.error, pattern);
  }
  const tooLarge = Buffer.concat([largest, Buffer.alloc(1)]);
  const large = await user('POST', '/api/messages', {
    conversationId: 'work',
    text: 'Big.',
    images: [{ data: base64(tooLarge) }],
  });
  assert.equal(large.status, 413);
  assert.equal(app.store.messages(1000).length, before);
});

test('the CLI sends pictures with a message and saves a picture of a message to a new file', async (t) => {
  const { url, token } = await team(t);
  const directory = await shortTempDir(t, 'images-cli');
  const red = join(directory, 'red.png'),
    svg = join(directory, 'evil.png');
  await writeFile(red, RED);
  await writeFile(svg, SVG_WITH_SCRIPT);
  const env = { MU_URL: url, MU_AGENT_ID: 'worker', MU_TOKEN: token('worker'), MU_CONVERSATION_ID: 'work' };
  const sent = /** @type {any} */ (await main(['say', '--image', red, '--image', red, '@lead Two of the same.'], env));
  assert.deepEqual(
    sent.images.map(({ width, height }) => `${width}×${height}`),
    ['3×2', '3×2'],
  );
  await assert.rejects(main(['say', '--image', svg, 'Look.'], env), {
    message: `${svg} is not a PNG, JPEG, GIF or WebP image; Mu reads the format from the bytes, not from a name.`,
  });
  await assert.rejects(main(['say', ...Array(5).fill(['--image', red]).flat(), 'Many.'], env), {
    message: 'A message holds at most 4 images; got 5.',
  });

  const lead = { ...env, MU_AGENT_ID: 'lead', MU_TOKEN: token('lead') };
  const out = join(directory, 'saved.png');
  assert.equal(
    await main(['image', '--message', String(sent.id), '--index', '2', '--out', out], lead),
    `Saved image 2 of message #${sent.id} (PNG, 3×2, ${RED.length} B) to ${out}`,
  );
  assert.deepEqual(await readFile(out), RED);
  await assert.rejects(main(['image', '--message', String(sent.id), '--out', out], lead), {
    message: `${out} exists; give --out a new file name.`,
  });
  await assert.rejects(main(['image', '--message', String(sent.id), '--index', '3', '--out', `${out}.2`], lead), {
    message: `Message #${sent.id} has 2 images; --index must be 1–2.`,
  });
  const plain = /** @type {any} */ (await main(['say', 'No pictures.'], env));
  await assert.rejects(main(['image', '--message', String(plain.id), '--out', `${out}.3`], lead), {
    message: `Message #${plain.id} has no images.`,
  });
  const outsider = { ...env, MU_AGENT_ID: 'outsider', MU_TOKEN: token('outsider') };
  await assert.rejects(main(['image', '--message', String(sent.id), '--out', `${out}.4`], outsider), /Unknown message/);
  assert.equal(existsSync(`${out}.4`), false);
});

// A runner whose turns record the command and its input, and the picture files that exist while the turn runs.
async function runnerFor(t, adapter, extra = {}) {
  const dataDir = await shortTempDir(t, 'images-runner');
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  store.createAgent({ id: 'worker', role: 'worker', adapter, cwd: ROOT, task: 'Look', ...extra });
  const identity = testIdentity(t);
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity,
    store,
    chat: { state: { connected: true }, async send() {} },
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    dataDir,
    // A stand-in socket: pi's sandbox profile needs its real path, not a listener.
    sockets: {
      ensure: async (id) => {
        await mkdir(join(dataDir, 'sockets'), { recursive: true });
        await writeFile(join(dataDir, 'sockets', `${id}.sock`), '');
        return join(dataDir, 'sockets', `${id}.sock`);
      },
    },
    custom: { echo: { command: 'echo-agent', args: [] } },
    codexRollouts: new CodexRollouts(join(ROOT, '.tmp/no-codex-home')),
    pricing: offlinePricing(),
    privatePaths: FAKE_PRIVATE_PATHS,
  });
  /** @type {{ command: any, input: string, files: Record<string, Buffer> }[]} */
  const turns = [];
  runner.execute = async (command, _agent, _message, prompt) => {
    const files = /** @type {Record<string, Buffer>} */ ({});
    for (const value of command.args) {
      const file = value.startsWith('--image=') ? value.slice(8) : value.startsWith('@') ? value.slice(1) : null;
      if (file) files[file] = await readFile(file);
    }
    turns.push({ command, input: command.input ?? prompt, files });
    return command.format === 'text'
      ? readTurn('text', 'NO_REPLY')
      : { ...readTurn(command.format, ''), text: 'NO_REPLY' };
  };
  t.after(async () => {
    runner.close();
    await until(() => !runner.active.size);
    store.close();
  });
  let count = 0;
  const send = (text, pictures) =>
    store.addMessage(`turn-${++count}`, 'user', text, 'dm-worker', {
      images: pictures.map((picture, index) => checkImage(picture, `Image ${index + 1}`)),
    });
  const run = async () => {
    const before = turns.length;
    runner.kick();
    await until(() => (!runner.active.size && turns.length > before) || store.agent('worker').lastError);
    assert.equal(store.agent('worker').lastError, null);
    await until(() => !runner.active.size);
    return turns.slice(before);
  };
  return { store, runner, identity, dataDir, turns, send, run };
}

test('Claude Code gets the pictures of a turn as image blocks of one stream-json user message', async (t) => {
  const { send, run } = await runnerFor(t, 'claude');
  const message = send('Which color?', [RED, BLUE]);
  const [turn] = await run();
  assert.deepEqual(turn.command.args.slice(-2), ['--input-format', 'stream-json']);
  assert.ok(turn.input.endsWith('\n'));
  const input = JSON.parse(turn.input);
  assert.equal(input.type, 'user');
  assert.equal(input.message.role, 'user');
  const [text, ...images] = input.message.content;
  assert.equal(text.type, 'text');
  assert.ok(
    text.text.includes(
      `Which color?\n[Image 1 of 2: PNG, 3×2, ${RED.length} B; it comes with this prompt as picture 1 of 2]`,
    ),
  );
  assert.ok(text.text.includes('[Image 2 of 2: PNG, 5×4'));
  assert.ok(text.text.includes(`#${message.id}`));
  assert.deepEqual(images, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64(RED) } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64(BLUE) } },
  ]);

  // A turn without pictures keeps the plain text prompt.
  send('Thanks.', []);
  const [plain] = await run();
  assert.ok(!plain.command.args.includes('--input-format'));
  assert.ok(plain.input.includes('Thanks.'));
  assert.throws(() => JSON.parse(plain.input));
});

test('Codex reads each picture from a file that lives only for the turn, in the data directory it denies to commands', async (t) => {
  const { identity, send, run } = await runnerFor(t, 'codex');
  send('Compare them.', [RED, BLUE]);
  const [turn] = await run();
  const images = turn.command.args.filter((value) => value.startsWith('--image='));
  assert.equal(images.length, 2);
  // The pictures come before the prompt on stdin, and each file holds its picture while the turn runs.
  assert.equal(turn.command.args.at(-1), '-');
  assert.equal(turn.command.args.indexOf(images[1]), turn.command.args.length - 2);
  const files = Object.keys(turn.files);
  assert.deepEqual(Object.values(turn.files), [RED, BLUE]);
  for (const file of files) {
    assert.match(file, new RegExp(`^${identity.dataDir}/turn-images/mu-image-[0-9a-f-]{36}\\.png$`));
    assert.equal(existsSync(file), false, 'the file is gone after the turn');
  }
  assert.ok(turn.input.includes('[Image 1 of 2: PNG, 3×2'));
  assert.ok(turn.input.includes('it comes with this prompt as picture 2 of 2]'));
});

test(
  'pi reads each picture from a file in its own pi home, the one directory of Mu data its sandbox lets it read',
  { skip: macOSOnly('the pi adapter runs pi inside the macOS Seatbelt sandbox and refuses elsewhere') },
  async (t) => {
    const { dataDir, send, run } = await runnerFor(t, 'pi', { model: 'google-vertex/gemini-3.5-flash-lite' });
    send('What is it?', [BLUE]);
    const [turn] = await run();
    const files = Object.keys(turn.files);
    assert.equal(files.length, 1);
    assert.equal(turn.command.args.at(-1), `@${files[0]}`);
    assert.match(files[0], /\/pi\/worker\/mu-image-[0-9a-f-]{36}\.png$/);
    assert.equal(await realpath(dirname(files[0])), await realpath(join(dataDir, 'pi', 'worker')));
    assert.deepEqual(turn.files[files[0]], BLUE);
    assert.equal(existsSync(files[0]), false);
    assert.deepEqual(
      (await readdir(join(dataDir, 'pi', 'worker'))).filter((name) => name.startsWith('mu-image-')),
      [],
    );
  },
);

test('a start removes the picture files that turns of a killed service left behind, and nothing else', async (t) => {
  const dataDir = await shortTempDir(t, 'images-sweep');
  const app = await createApp({
    home: await temporaryMuHome(t),
    port: await freePort(),
    dataDir,
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
  });
  t.after(() => app.close());
  const staged = (extension) => `mu-image-${randomUUID()}.${extension}`;
  const plant = async (directory, names) => {
    await mkdir(directory, { recursive: true });
    for (const name of names) await writeFile(join(directory, name), RED);
  };
  const codex = join(app.identity.dataDir, 'turn-images');
  const pi = join(dataDir, 'pi', 'worker');
  const kept = ['mu-image-notes.png', 'screenshot.png', `${staged('png')}.bak`];
  await plant(codex, [staged('png'), staged('webp'), ...kept]);
  await plant(pi, [staged('jpg'), staged('gif'), ...kept]);
  await plant(join(pi, 'sessions'), [staged('png')]);
  await app.start();
  assert.deepEqual((await readdir(codex)).sort(), [...kept].sort());
  assert.deepEqual((await readdir(pi)).sort(), [...kept, 'sessions'].sort());
  assert.equal((await readdir(join(pi, 'sessions'))).length, 1, 'only the top of a pi home holds pictures');
});

test('a CLI that takes no pictures from Mu reads in the prompt how to save each one', async (t) => {
  const { send, run } = await runnerFor(t, 'echo');
  const message = send('Look at this.', [RED]);
  const [turn] = await run();
  assert.deepEqual(turn.command.args, []);
  assert.ok(
    turn.input.includes(
      `Look at this.\n[Image 1 of 1: PNG, 3×2, ${RED.length} B; your CLI takes no pictures from Mu, so it is not in this prompt: save it with ${muCommand(ROOT)} image --message ${message.id} --index 1 --out FILE and read that file]`,
    ),
    turn.input.slice(-600),
  );
});

test('a turn carries at most eight pictures, and the messages past them wait for the next turn', async (t) => {
  const { send, run, turns } = await runnerFor(t, 'claude');
  const four = [RED, BLUE, RED, BLUE];
  const first = send('One.', four),
    second = send('Two.', four),
    third = send('Three.', four);
  await run();
  await until(() => turns.length === 2);
  const content = turns.map((turn) => JSON.parse(turn.input).message.content);
  assert.deepEqual(
    content.map((blocks) => blocks.filter((block) => block.type === 'image').length),
    [8, 4],
  );
  assert.ok(content[0][0].text.includes(`#${first.id}`) && content[0][0].text.includes(`#${second.id}`));
  assert.ok(!content[0][0].text.includes('Three.'));
  assert.ok(content[1][0].text.includes(`#${third.id}`));
});

test('a Codex picture path with a comma fails the turn instead of leaving the agent without the picture', () => {
  const codex = { dataDir: '/data', credentialFile: '/data/credential', privatePaths: [] };
  const agent = { id: 'worker', role: 'worker', adapter: 'codex', cwd: ROOT };
  assert.throws(
    () => commandFor(agent, ROOT, {}, {}, { codex, images: [{ file: '/data,x/turn-images/a.png' }] }),
    /Codex splits --image paths at commas, so it cannot read \/data,x\/turn-images\/a\.png/,
  );
  assert.throws(
    () => commandFor({ ...agent, adapter: 'demo' }, ROOT, {}, {}, { images: [{ file: '/a.png' }] }),
    /The demo adapter takes no pictures/,
  );
});

test('a one-line excerpt of a message with pictures says how many and how to save one', async (t) => {
  const store = new Store();
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'claude', cwd: ROOT, task: 'Coordinate' });
  const runner = new Runner({
    home: await temporaryMuHome(t),
    identity: testIdentity(t),
    store,
    chat: { state: { connected: true }, async send() {} },
    root: ROOT,
    url: 'http://127.0.0.1:4310',
    codexRollouts: new CodexRollouts(join(ROOT, '.tmp/no-codex-home')),
    pricing: offlinePricing(),
  });
  /** @type {string[]} */
  const prompts = [];
  runner.execute = async (command, _agent, _message, prompt) => {
    prompts.push(prompt);
    return { ...readTurn(command.format, ''), text: 'NO_REPLY' };
  };
  t.after(async () => {
    runner.close();
    await until(() => !runner.active.size);
    store.close();
  });
  // The lead's session of another conversation posted in its direct chat; the next direct turn carries that message.
  const posted = store.addMessage('other-session', 'lead', 'Here is the chart.', 'dm-lead', {
    images: [checkImage(RED, 'Image 1'), checkImage(BLUE, 'Image 2')],
  });
  store.addMessage('trigger', 'user', 'Thanks', 'dm-lead');
  runner.kick();
  await until(() => prompts.length === 1 && !runner.active.size);
  assert.ok(
    prompts[0].includes(
      `#${posted.id}: Here is the chart. [2 images: save one with image --message ${posted.id} --index N --out FILE]`,
    ),
  );
});

// A Responses API that records what the turn sends and answers with a final message.
async function recordingModel(t) {
  /** @type {any[]} */
  const inputs = [];
  const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const usage = {
    input_tokens: 0,
    input_tokens_details: null,
    output_tokens: 0,
    output_tokens_details: null,
    total_tokens: 0,
  };
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.method !== 'POST' || !request.url.endsWith('/responses')) return response.writeHead(404).end();
      inputs.push(JSON.parse(body).input);
      const item = {
        type: 'message',
        role: 'assistant',
        id: 'reply',
        content: [{ type: 'output_text', text: 'NO_REPLY' }],
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        sse([
          { type: 'response.created', response: { id: 'r' } },
          { type: 'response.output_item.done', item },
          { type: 'response.completed', response: { id: 'r', usage } },
        ]),
      );
    });
  });
  const port = await listenLocal(server);
  t.after(() => server.close());
  return { inputs, port };
}

test(
  'a real Codex turn with the arguments Mu builds sends the picture file to its model as an input image',
  { skip: seatbeltSkip || (!codexInstalled && 'codex is not installed') },
  async (t) => {
    const { runner, store, identity } = await runnerFor(t, 'codex', { model: 'mock-model' });
    const model = await recordingModel(t);
    const codexHome = await shortTempDir(t, 'images-codex-home');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    runner.execute = async (command, _agent, _message, prompt) => {
      const exec = command.args.indexOf('exec');
      const child = spawn(
        'codex',
        [...command.args.slice(0, exec), ...mockProvider(model.port), ...command.args.slice(exec)],
        { cwd: ROOT, env: { ...env, ...command.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (data) => (stdout += data));
      child.stderr.on('data', (data) => (stderr += data));
      child.stdin.end(prompt);
      const code = await new Promise((resolve) => child.on('close', resolve));
      assert.equal(code, 0, stderr.slice(-2000));
      return readTurn(command.format, stdout);
    };
    store.addMessage('codex-picture', 'user', 'Which color is this?', 'dm-worker', {
      images: [checkImage(RED, 'Image 1')],
    });
    runner.kick();
    await until(() => model.inputs.length > 0 && !runner.active.size);
    assert.equal(store.agent('worker').lastError, null);
    const parts = model.inputs[0].flatMap((item) => (Array.isArray(item.content) ? item.content : []));
    const images = parts.filter((part) => part.type === 'input_image');
    assert.equal(images.length, 1, JSON.stringify(parts.map((part) => part.type)));
    assert.match(images[0].image_url, /^data:image\/png;base64,/);
    assert.deepEqual(Buffer.from(images[0].image_url.split(',')[1], 'base64'), RED);
    assert.ok(parts.some((part) => part.type === 'input_text' && part.text.includes('Which color is this?')));
    assert.deepEqual(await readdir(join(identity.dataDir, 'turn-images')), []);
  },
);
