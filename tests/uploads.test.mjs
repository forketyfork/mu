import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../src/server.mjs';
import { UploadStore, MAX_MESSAGE_FILES, MAX_UPLOAD_BYTES, uploadName } from '../src/uploads.mjs';
import { MAX_IMAGES } from '../src/images.mjs';
import { pngImage } from './image-fixture.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { FakeChat } from './browser/support.mjs';
import { freePort, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { userHeaders } from './identity-fixture.mjs';

const bytes = Buffer.from('contents that must never be treated as a web page');

test('upload names stay display data and reject paths and hidden controls', () => {
  assert.equal(uploadName('quarter%20plan.txt'), 'quarter plan.txt');
  assert.throws(() => uploadName('%2E%2E%2Fsecret'), /cannot contain a path/);
  assert.throws(() => uploadName('bad%0Aname.txt'), /control characters/);
  assert.throws(() => uploadName('report%202gpj.%E2%80%AEgnp'), /control characters/);
  assert.throws(() => uploadName('%E0%A4%A'), /not valid URL encoding/);
});

test('uploads are private, attached to member-visible messages and served as inert downloads', async (t) => {
  const port = await freePort();
  const dataDir = await shortTempDir(t, 'uploads-http');
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir,
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  app.runner.paused = true;
  app.store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  app.store.createAgent({ id: 'worker', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const user = userHeaders(app);
  const call = (path, { method = 'GET', headers = user, body = undefined } = {}) =>
    fetch(`${url}${path}`, { method, headers, body });
  const sendUpload = (name, data, headers = user) =>
    call('/api/uploads', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) },
      body: data,
    });

  assert.equal((await sendUpload('secret.txt', bytes, {})).status, 401);
  const agentHeaders = { Authorization: `Bearer ${app.identity.issue('lead')}` };
  assert.equal((await sendUpload('secret.txt', bytes, agentHeaders)).status, 403);
  assert.equal((await sendUpload('../secret.txt', bytes)).status, 400);
  assert.equal((await sendUpload('large.bin', Buffer.alloc(MAX_UPLOAD_BYTES + 1))).status, 413);

  const uploadResponse = await sendUpload('quarter plan.txt', bytes);
  assert.equal(uploadResponse.status, 201);
  const staged = await uploadResponse.json();
  assert.deepEqual(Object.keys(staged), ['id']);
  const uploadsDirectory = join(dataDir, 'uploads');
  const stagedDirectory = join(uploadsDirectory, (await readdir(uploadsDirectory))[0]);
  const stagedPath = join(stagedDirectory, staged.id);
  assert.equal(await readFile(stagedPath, 'utf8'), bytes.toString());
  assert.equal((await lstat(stagedPath)).mode & 0o777, 0o600);
  assert.equal((await lstat(stagedDirectory)).mode & 0o777, 0o700);

  const sentResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'dm-lead', text: '@lead inspect this file', uploads: [staged.id] }),
  });
  assert.equal(sentResponse.status, 201);
  const message = await sentResponse.json();
  assert.deepEqual(message.files, [{ name: 'quarter plan.txt', bytes: bytes.length, path: stagedPath }]);
  assert.equal(app.store.inbox('lead').at(-1).files[0].path, stagedPath);

  const fileResponse = await call(`/api/messages/${message.id}/files/1`);
  assert.equal(fileResponse.status, 200);
  assert.equal(fileResponse.headers.get('content-type'), 'application/octet-stream');
  assert.equal(fileResponse.headers.get('x-content-type-options'), 'nosniff');
  assert.match(fileResponse.headers.get('content-security-policy'), /sandbox/);
  assert.match(fileResponse.headers.get('content-disposition'), /^attachment; /);
  assert.equal(Buffer.from(await fileResponse.arrayBuffer()).toString(), bytes.toString());
  assert.equal(
    (
      await call(`/api/messages/${message.id}/files/1`, {
        headers: { Authorization: `Bearer ${app.identity.issue('worker')}` },
      })
    ).status,
    404,
  );
  assert.equal((await call(`/api/messages/${message.id}/files/1`, { headers: agentHeaders })).status, 200);
  assert.equal(
    (await call(`/api/uploads/${staged.id}`, { method: 'DELETE' })).status,
    404,
    'a sent upload cannot be discarded',
  );

  const image = pngImage(3, 2);
  const imageResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'dm-lead',
      text: '@lead inspect the image',
      images: [{ data: image.toString('base64') }],
    }),
  });
  assert.equal(imageResponse.status, 201);
  const imageMessage = await imageResponse.json();
  assert.equal(imageMessage.files[0].name, 'Image 1.png');
  assert.ok(imageMessage.files[0].path.startsWith(join(dataDir, 'uploads')));
  assert.ok(imageMessage.images[0].path.startsWith(join(dataDir, 'uploads')));
  assert.deepEqual(app.store.messageImage(imageMessage.id, 1), image);
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS count FROM message_images').get().count, 0);
  const imageResponseBytes = await call(`/api/messages/${imageMessage.id}/images/1`);
  assert.equal(imageResponseBytes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await imageResponseBytes.arrayBuffer()), image);

  const uploadedImage = await (await sendUpload('chart.png', image)).json();
  const attachedImage = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'dm-lead', text: '@lead inspect this upload', uploads: [uploadedImage.id] }),
  });
  assert.equal(attachedImage.status, 201);
  const attachedImageMessage = await attachedImage.json();
  assert.equal(attachedImageMessage.files[0].name, 'chart.png');
  assert.equal(attachedImageMessage.images[0].name, 'chart.png');
  assert.deepEqual(app.store.messageImage(attachedImageMessage.id, 1), image);

  const tooManyImageUploads = await Promise.all(
    Array.from({ length: MAX_IMAGES + 1 }, (_, index) => sendUpload(`image-${index}.png`, image)),
  );
  const imageIds = await Promise.all(tooManyImageUploads.map((response) => response.json().then(({ id }) => id)));
  const tooManyImages = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'dm-lead', text: '@lead inspect these', uploads: imageIds }),
  });
  assert.equal(tooManyImages.status, 400);
  assert.match((await tooManyImages.json()).error, /at most 4 images/);

  const storedBeforeRejectedMessage = await readdir(stagedDirectory);
  const rejectedImage = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'dm-lead', text: ' ', images: [{ data: image.toString('base64') }] }),
  });
  assert.equal(rejectedImage.status, 400);
  assert.deepEqual(await readdir(stagedDirectory), storedBeforeRejectedMessage);

  const tooManyUploads = await Promise.all(
    Array.from({ length: MAX_MESSAGE_FILES + 1 }, (_, index) => sendUpload(`file-${index}.bin`, bytes)),
  );
  const uploadIds = await Promise.all(tooManyUploads.map((response) => response.json().then(({ id }) => id)));
  const tooManyFiles = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'dm-lead', text: '@lead inspect these', uploads: uploadIds }),
  });
  assert.equal(tooManyFiles.status, 400);
  assert.match((await tooManyFiles.json()).error, /at most 10 upload IDs/);

  const removable = await (await sendUpload('remove me.bin', bytes)).json();
  assert.equal((await call(`/api/uploads/${removable.id}`, { method: 'DELETE' })).status, 200);
  await assert.rejects(readFile(join(uploadsDirectory, (await readdir(uploadsDirectory))[0], removable.id)), {
    code: 'ENOENT',
  });
});

test('upload storage classifies supported still images and uses generated storage names', async (t) => {
  const store = new UploadStore(await shortTempDir(t, 'uploads-store'));
  await store.initialize();
  const image = pngImage(4, 3);
  const staged = await store.stage(image, 'chart.png');
  assert.deepEqual(staged.image, { type: 'image/png', width: 4, height: 3, bytes: image.length });
  assert.equal(staged.name, 'chart.png');
  assert.equal(staged.path.split('/').at(-1), staged.id);
});
