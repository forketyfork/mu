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
    [`Open Image 1 of 2: PNG, 3×2, ${RED.length} B`, 'Open Image 2 of 2: JPEG, 1280×720, 224.6 KiB'],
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

const file = (window, bytes, name, type) => new window.File([bytes], name, { type });

const strip = (ui) =>
  [...ui.window.document.querySelectorAll('#composer-images .composer-image-name')].map((item) => item.textContent);

test('the user adds pictures to a message by picking, pasting and dropping them, and they go with its text', async (t) => {
  /** @type {any[]} */
  const posts = [];
  /** @type {'refuse' | 'old' | 'take'} */
  let service = 'refuse';
  const ui = await fixture(t, {
    route: (path, options) => {
      if (path !== '/api/messages' || options?.method !== 'POST') return null;
      const body = JSON.parse(options.body);
      posts.push(body);
      if (service === 'refuse')
        return Response.json({ error: 'Image 1 is an animated GIF; Mu takes still images' }, { status: 400 });
      // A service older than images posts the text and leaves the pictures out of its answer.
      if (service === 'old') return Response.json({ id: 8, text: body.text }, { status: 201 });
      return Response.json({ id: 9, images: body.images.map(() => ({ type: 'image/png' })) }, { status: 201 });
    },
  });
  await openChat(ui);
  const { window } = ui;
  const picker = ui.$('#image-input');
  let opened = 0;
  picker.click = () => (opened += 1);
  ui.click('#attach-images');
  assert.equal(opened, 1, 'the button opens the file picker');
  Object.defineProperty(picker, 'files', { configurable: true, value: [file(window, RED, 'red.png', 'image/png')] });
  picker.dispatchEvent(new window.Event('change'));
  assert.deepEqual(strip(ui), [`red.png · PNG · ${RED.length} B`]);
  assert.equal(ui.$('#composer-images').hidden, false);

  // A copied picture is pasted as a picture; a copy that has text pastes the text.
  const paste = (data) => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: data });
    ui.$('#message-input').dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(paste({ files: [file(window, BLUE, 'image.png', 'image/png')], types: ['Files'] }), true);
  assert.equal(paste({ files: [file(window, BLUE, 'cells.png', 'image/png')], types: ['text/plain', 'Files'] }), false);
  assert.deepEqual(strip(ui), [`red.png · PNG · ${RED.length} B`, `image.png · PNG · ${BLUE.length} B`]);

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
    file(window, RED, 'third.png', 'image/png'),
    file(window, RED, 'fifth.png', 'image/png'),
  ]);
  assert.equal(dropped.defaultPrevented, true);
  assert.ok(!pane.classList.contains('dropping'));
  assert.equal(strip(ui).length, 4);
  assert.equal(
    ui.$('#chat-error').textContent,
    'evil.svg is not a PNG, JPEG, GIF or WebP image. A message holds at most 4 images.',
  );

  // A file dropped outside the chat is not opened by the browser in place of the dashboard, and is not added.
  const outside = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(outside, 'dataTransfer', {
    value: { types: ['Files'], files: [file(window, RED, 'stray.png', 'image/png')], dropEffect: 'copy' },
  });
  ui.$('.rail').dispatchEvent(outside);
  assert.equal(outside.defaultPrevented, true);
  assert.equal(outside.dataTransfer.dropEffect, 'none');
  assert.equal(strip(ui).length, 4);

  ui.$('#composer-images [aria-label="Remove third.png"]').click();
  assert.deepEqual(strip(ui).length, 3);

  // The pictures stay with their conversation, as its draft does.
  ui.click('[data-conversation="room-a"]');
  assert.equal(ui.$('#composer-images').hidden, true);
  ui.click('[data-conversation="dm-lead"]');
  assert.equal(strip(ui).length, 3);

  // Pictures alone do not make a message: the text is still needed.
  assert.equal(ui.$('#send-message').disabled, true);
  ui.$('#message-input').value = '@lead Look at these';
  ui.$('#message-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  ui.$('#message-form').requestSubmit();
  await settle();
  await settle();
  // A refused message keeps its pictures, and Mu's reason is shown.
  assert.equal(ui.$('#chat-error').textContent, 'Message not sent: Image 1 is an animated GIF; Mu takes still images');
  assert.equal(strip(ui).length, 3);

  // A service that dropped the pictures posted the text: the text goes, the pictures stay to be sent again.
  service = 'old';
  ui.$('#message-form').requestSubmit();
  await settle();
  await settle();
  assert.match(ui.$('#chat-error').textContent, /^Mu posted the message without its pictures: .*Restart Mu/);
  assert.equal(ui.$('#message-input').value, '');
  assert.equal(strip(ui).length, 3);

  service = 'take';
  ui.$('#message-input').value = '@lead Look at these';
  ui.$('#message-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  ui.$('#message-form').requestSubmit();
  await settle();
  await settle();
  assert.equal(ui.$('#chat-error').textContent, '');
  const sent = posts.at(-1);
  assert.equal(sent.text, '@lead Look at these');
  assert.deepEqual(
    sent.images.map(({ data }) => Buffer.from(data, 'base64')),
    [RED, BLUE, gifImage(2, 2, 2)],
  );
  assert.equal(ui.$('#composer-images').hidden, true);
  assert.deepEqual(strip(ui), []);
  assert.equal(ui.$('#message-input').value, '');
});
