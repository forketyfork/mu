import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, initialState, message, settle } from './ui-fixture.mjs';
import { gifImage, pngImage, SVG_WITH_SCRIPT } from './image-fixture.mjs';

const RED = pngImage(3, 2);
const BLUE = pngImage(5, 4, { color: [20, 40, 220] });

function withPictures() {
  const state = initialState();
  state.messages = [
    message(1),
    message(2, 'room-a'),
    {
      ...message(3),
      text: 'Two screenshots.',
      images: [
        { type: 'image/png', width: 3, height: 2, bytes: RED.length },
        { type: 'image/jpeg', width: 1280, height: 720, bytes: 230_000 },
      ],
    },
  ];
  return state;
}

// Serves the first picture of message 3; Mu no longer has the second.
const pictures = (path) => {
  if (path === '/api/messages/3/images/1') return new Response(RED, { headers: { 'Content-Type': 'image/png' } });
  if (path === '/api/messages/3/images/2') return Response.json({ error: 'Message 3 has no image 2' }, { status: 404 });
  return null;
};

const openChat = async (ui) => {
  // JSDOM has no modal dialogs.
  ui.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  ui.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new ui.window.Event('close'));
  };
  ui.click('.rail-link[data-view="chat"]');
  await settle();
};

test('a message shows a thumbnail per picture, fetched with the credential, and the viewer shows each one large', async (t) => {
  const ui = await fixture(t, { initial: withPictures(), route: pictures });
  await openChat(ui);
  const tiles = [...ui.window.document.querySelectorAll('#messages [data-message="3"] .message-image')];
  assert.deepEqual(
    tiles.map((tile) => tile.getAttribute('aria-label')),
    [
      `Open Image 1 of 2: Image 1 · PNG, 3×2, ${RED.length} B`,
      'Open Image 2 of 2: Image 2 · JPEG, 1280×720, 224.6 KiB',
    ],
  );
  // Each thumbnail has its size before its picture arrives, at most 320×240 and never larger than the picture.
  const [small, large] = tiles.map((tile) => tile.querySelector('img'));
  assert.deepEqual([small.style.width, small.style.aspectRatio], ['3px', '3 / 2']);
  assert.deepEqual([large.style.width, large.style.aspectRatio], ['320px', '1280 / 720']);

  const fetched = ui.requests.filter((request) => request.path === '/api/messages/3/images/1');
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].options.headers.Authorization, `Bearer ${'b'.repeat(64)}`);
  assert.match(small.src, /^blob:/);
  assert.deepEqual(Buffer.from(await ui.objectUrls.get(small.src).arrayBuffer()), RED);
  small.dispatchEvent(new ui.window.Event('load'));
  assert.equal(ui.objectUrls.has(small.src), false, 'the URL goes once the picture is drawn');
  assert.ok(tiles[1].classList.contains('failed'));
  assert.equal(tiles[1].querySelector('.message-image-error').textContent, 'Not loaded: Message 3 has no image 2');

  tiles[0].click();
  await settle();
  const viewer = ui.$('dialog.image-viewer');
  assert.equal(viewer.open, true);
  assert.equal(
    viewer.querySelector('.image-viewer-caption').textContent,
    `Image 1 of 2 from lead · PNG, 3×2, ${RED.length} B`,
  );
  const shown = viewer.querySelector('.image-viewer-image');
  assert.match(shown.src, /^blob:/);
  assert.equal(shown.width, 3);
  viewer.dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await settle();
  assert.match(viewer.querySelector('.image-viewer-caption').textContent, /^Image 2 of 2 from lead · JPEG/);
  assert.equal(
    viewer.querySelector('.image-viewer-error').textContent,
    'The image could not be loaded: Message 3 has no image 2',
  );
  viewer.querySelector('.image-viewer-close').click();
  assert.equal(viewer.open, false);

  // A rebuilt chat shows the picture it has without fetching it again.
  ui.click('[data-conversation="room-a"]');
  ui.click('[data-conversation="dm-lead"]');
  await settle();
  assert.match(ui.$('#messages [data-message="3"] .message-image img').src, /^blob:/);
  assert.equal(ui.requests.filter((request) => request.path === '/api/messages/3/images/1').length, 1);
});

test('a picture opened right after another one closed stays in the viewer when the late close event arrives', async (t) => {
  const ui = await fixture(t, { initial: withPictures(), route: pictures });
  await openChat(ui);
  // As in a browser: close() returns first, and the event follows in a task of its own.
  const closeEvents = [];
  ui.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    closeEvents.push(() => this.dispatchEvent(new ui.window.Event('close')));
  };
  const tile = ui.$('#messages [data-message="3"] .message-image');
  tile.click();
  await settle();
  const viewer = ui.$('dialog.image-viewer');
  const shown = viewer.querySelector('.image-viewer-image');
  viewer.querySelector('.image-viewer-close').click();
  assert.equal(viewer.open, false);
  tile.click();
  closeEvents.shift()();
  await settle();
  assert.equal(viewer.open, true);
  assert.match(shown.src, /^blob:/, 'the picture is drawn');
  viewer.querySelector('.image-viewer-next').click();
  assert.match(viewer.querySelector('.image-viewer-caption').textContent, /^Image 2 of 2/, 'Next still works');

  viewer.querySelector('.image-viewer-close').click();
  closeEvents.shift()();
  assert.equal(shown.hasAttribute('src'), false, 'a closed viewer keeps no picture');
});

test('a message marks an unavailable upload without hiding its other files', async (t) => {
  const state = initialState();
  state.messages.push({
    ...message(3),
    files: [
      { name: 'missing.txt', bytes: 5, unavailable: true },
      { name: 'available.txt', bytes: 9 },
    ],
  });
  const ui = await fixture(t, { initial: state });
  await openChat(ui);
  const files = [...ui.window.document.querySelectorAll('#messages [data-message="3"] .message-file')];
  assert.equal(files.length, 2);
  assert.equal(files[0].querySelector('.message-file-error').textContent, 'File unavailable');
  assert.equal(files[0].querySelector('.message-file-download'), null);
  assert.equal(files[1].querySelector('.message-file-download').textContent, 'Download');
});

const file = (window, bytes, name, type) => new window.File([bytes], name, { type });

const strip = (ui) =>
  [...ui.window.document.querySelectorAll('#composer-files .composer-file-name')].map((item) => item.textContent);

test('the user adds files to a message by picking, pasting and dropping them, and they go with its text', async (t) => {
  /** @type {any[]} */
  const posts = [];
  let uploaded = 0;
  /** @type {'refuse' | 'old' | 'take'} */
  let service = 'refuse';
  const ui = await fixture(t, {
    route: (path, options) => {
      if (path === '/api/uploads' && options?.method === 'POST')
        return Response.json({ id: `upload-${++uploaded}` }, { status: 201 });
      if (path !== '/api/messages' || options?.method !== 'POST') return null;
      const body = JSON.parse(options.body);
      posts.push(body);
      if (service === 'refuse')
        return Response.json({ error: 'Chat text must mention a room member' }, { status: 400 });
      // A service older than uploads posts the text and leaves files out of its answer.
      if (service === 'old') return Response.json({ id: 8, text: body.text }, { status: 201 });
      return Response.json({ id: 9, files: body.uploads.map(() => ({ name: 'file' })) }, { status: 201 });
    },
  });
  await openChat(ui);
  const { window } = ui;
  const picker = ui.$('#file-input');
  let opened = 0;
  picker.click = () => (opened += 1);
  ui.click('#attach-files');
  assert.equal(opened, 1, 'the button opens the file picker');
  Object.defineProperty(picker, 'files', { configurable: true, value: [file(window, RED, 'red.png', 'image/png')] });
  picker.dispatchEvent(new window.Event('change'));
  await settle();
  assert.deepEqual(strip(ui), ['red.png']);
  assert.equal(ui.$('#composer-files').hidden, false);
  assert.ok(ui.$('#composer-files .composer-file-picture'), 'a still image keeps its preview');

  // A copied picture is pasted as a picture; a copy that has text pastes the text.
  const paste = (data) => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: data });
    ui.$('#message-input').dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(paste({ files: [file(window, BLUE, 'image.png', 'image/png')], types: ['Files'] }), true);
  assert.equal(paste({ files: [file(window, BLUE, 'cells.png', 'image/png')], types: ['text/plain', 'Files'] }), false);
  assert.deepEqual(strip(ui), ['red.png', 'image.png']);

  // A drop anywhere on the chat adds what Mu takes, and says what it leaves out.
  const pane = ui.$('#team-chat');
  const drag = (type, files) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } });
    ui.$('#messages').dispatchEvent(event);
    return event;
  };
  assert.equal(drag('dragover', []).defaultPrevented, true);
  assert.ok(pane.classList.contains('dropping'));
  const dropped = drag('drop', [
    file(window, SVG_WITH_SCRIPT, 'evil.svg', 'image/svg+xml'),
    file(window, gifImage(2, 2, 2), 'anim.gif', 'image/gif'),
    file(window, RED, 'notes.txt', 'text/plain'),
  ]);
  assert.equal(dropped.defaultPrevented, true);
  assert.ok(!pane.classList.contains('dropping'));
  assert.equal(strip(ui).length, 5);
  assert.equal(ui.$('#chat-error').textContent, '');
  assert.ok(ui.$('#composer-files .composer-file-icon'), 'other file types have a file icon');

  // A file dropped outside the chat is not opened by the browser in place of the dashboard, and is not added.
  const outside = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(outside, 'dataTransfer', {
    value: { types: ['Files'], files: [file(window, RED, 'stray.png', 'image/png')], dropEffect: 'copy' },
  });
  ui.$('.rail').dispatchEvent(outside);
  assert.equal(outside.defaultPrevented, true);
  assert.equal(outside.dataTransfer.dropEffect, 'none');
  assert.equal(strip(ui).length, 5);

  ui.$('#composer-files [aria-label="Remove evil.svg"]').click();
  assert.deepEqual(strip(ui).length, 4);

  // The files stay with their conversation, as its draft does.
  ui.click('[data-conversation="room-a"]');
  assert.equal(ui.$('#composer-files').hidden, true);
  ui.click('[data-conversation="dm-lead"]');
  assert.equal(strip(ui).length, 4);

  // Files alone do not make a message: the text is still needed.
  assert.equal(ui.$('#send-message').disabled, true);
  ui.$('#message-input').value = 'No mention';
  ui.$('#message-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  ui.$('#message-form').requestSubmit();
  await settle();
  await settle();
  // A refused message keeps its files, and Mu's reason is shown.
  assert.equal(ui.$('#chat-error').textContent, 'Message not sent: Chat text must mention a room member');
  assert.equal(strip(ui).length, 4);

  // A service that dropped the files posted the text: the text goes, the files stay to be sent again.
  service = 'old';
  ui.$('#message-form').requestSubmit();
  await settle();
  await settle();
  assert.match(ui.$('#chat-error').textContent, /^Mu posted the message without its files: .*Restart Mu/);
  assert.equal(ui.$('#message-input').value, '');
  assert.equal(strip(ui).length, 4);

  service = 'take';
  ui.$('#message-input').value = '@lead Look at these';
  ui.$('#message-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  ui.$('#message-form').requestSubmit();
  await settle();
  await settle();
  assert.equal(ui.$('#chat-error').textContent, '');
  const sent = posts.at(-1);
  assert.equal(sent.text, '@lead Look at these');
  assert.equal(sent.uploads.length, 4);
  assert.deepEqual(
    posts.map(({ uploads }) => uploads),
    [
      ['upload-1', 'upload-2', 'upload-3', 'upload-4'],
      ['upload-1', 'upload-2', 'upload-3', 'upload-4'],
      ['upload-1', 'upload-2', 'upload-3', 'upload-4'],
    ],
  );
  assert.equal(ui.$('#composer-files').hidden, true);
  assert.deepEqual(strip(ui), []);
  assert.equal(ui.$('#message-input').value, '');
});

test('a file name and declared MIME type cannot make an SVG render as an image preview', async (t) => {
  const ui = await fixture(t);
  await openChat(ui);
  const spoofedImage = file(ui.window, SVG_WITH_SCRIPT, 'badge.png', 'image/png');
  const event = new ui.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [spoofedImage], types: ['Files'] } });
  ui.$('#message-input').dispatchEvent(event);
  await settle();
  assert.deepEqual(strip(ui), ['badge.png']);
  assert.equal(ui.$('#composer-files .composer-file-picture'), null);
  assert.equal(ui.$('#composer-files .composer-file-icon').textContent, 'PNG');
});

test('the composer refuses path names and displays hidden filename controls visibly', async (t) => {
  const ui = await fixture(t);
  await openChat(ui);
  const picker = ui.$('#file-input');
  Object.defineProperty(picker, 'files', {
    configurable: true,
    value: [
      file(ui.window, 'private', '../secret.txt', 'text/plain'),
      file(ui.window, 'notes', 'plan\u202eexe.txt', 'text/plain'),
      file(ui.window, 'private', 'report.pdf\u{E0049}', 'text/plain'),
    ],
  });
  picker.dispatchEvent(new ui.window.Event('change'));
  assert.deepEqual(strip(ui), []);
  assert.match(ui.$('#chat-error').textContent, /cannot contain paths or hidden characters/);
  assert.match(ui.$('#chat-error').textContent, /U\+202E/);
  assert.match(ui.$('#chat-error').textContent, /U\+E0049/);
  assert.doesNotMatch(ui.$('#chat-error').textContent, /\u202e/);
});

test('the composer names pasted files that have no browser filename', async (t) => {
  const ui = await fixture(t);
  await openChat(ui);
  const pasted = file(ui.window, BLUE, '', 'image/png');
  const event = new ui.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [pasted], types: ['Files'] } });
  ui.$('#message-input').dispatchEvent(event);
  await settle();
  assert.deepEqual(strip(ui), ['pasted-image-1.png']);
  assert.equal(ui.$('#chat-error').textContent, '');
  assert.ok(ui.$('#composer-files .composer-file-picture'));
});

test('a nameless pasted file gets the extension of its sniffed image type', async (t) => {
  const ui = await fixture(t);
  await openChat(ui);
  const pasted = file(ui.window, BLUE, '', 'image/jpeg');
  const event = new ui.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [pasted], types: ['Files'] } });
  ui.$('#message-input').dispatchEvent(event);
  await settle();
  assert.deepEqual(strip(ui), ['pasted-image-1.png']);
  assert.equal(ui.$('#chat-error').textContent, '');
  assert.equal(ui.$('#composer-files .composer-file-picture'), null);
});

test('a dashboard reports when the running service does not have the upload endpoint', async (t) => {
  const ui = await fixture(t, {
    route: (path, options) =>
      path === '/api/uploads' && options?.method === 'POST'
        ? Response.json({ error: 'Not found' }, { status: 404 })
        : null,
  });
  await openChat(ui);
  const picker = ui.$('#file-input');
  Object.defineProperty(picker, 'files', {
    configurable: true,
    value: [file(ui.window, 'hello', 'notes.txt', 'text/plain')],
  });
  picker.dispatchEvent(new ui.window.Event('change'));
  ui.$('#message-input').value = '@lead Read this';
  ui.$('#message-input').dispatchEvent(new ui.window.Event('input', { bubbles: true }));
  ui.$('#message-form').requestSubmit();
  await settle();
  assert.match(ui.$('#chat-error').textContent, /Restart Mu, then reload this page/);
  assert.equal(ui.$('#message-input').value, '@lead Read this');
  assert.deepEqual(strip(ui), ['notes.txt']);
});
