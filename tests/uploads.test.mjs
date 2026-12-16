import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { plainMessageText } from '../src/attachments.mjs';
import { createApp, ROOT } from '../src/server.mjs';
import {
  UploadStore,
  MAX_MESSAGE_FILES,
  MAX_PENDING_AGE_MS,
  MAX_UPLOAD_BYTES,
  filePlaceholder,
  uploadExtension,
  uploadName,
} from '../src/uploads.mjs';
import { Store } from '../src/store.mjs';
import { MAX_IMAGES } from '../src/images.mjs';
import { main } from '../src/cli.mjs';
import { pngImage } from './image-fixture.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { FakeChat } from './browser/support.mjs';
import { freePort, shortTempDir, temporaryMuHome } from './isolation.mjs';
import { userHeaders } from './identity-fixture.mjs';

const bytes = Buffer.from('contents that must never be treated as a web page');

test('upload names stay display data and reject paths and hidden controls', () => {
  assert.equal(uploadName('quarter%20plan.txt'), 'quarter plan.txt');
  assert.equal(uploadName(encodeURIComponent('x'.repeat(255))), 'x'.repeat(255));
  assert.throws(() => uploadName('%2E%2E%2Fsecret'), /cannot contain a path/);
  for (const name of [
    '.',
    '..',
    'folder\\secret.txt',
    'x'.repeat(256),
    'bad\nname.txt',
    'report.pdf\u{E0049}\u{E0047}\u{E004E}\u{E004F}\u{E0052}\u{E0045}',
    'line\u2028separator',
    'paragraph\u2029separator',
    'soft\u00adhyphen',
    'join\u200ccontrol',
    'interlinear\ufff9annotation',
    'old\u180eformat',
    'selector\u{E0100}',
    'private\ue000use',
  ])
    assert.throws(() => uploadName(encodeURIComponent(name)), /path or hidden characters/);
  assert.throws(() => uploadName('report%202gpj.%E2%80%AEgnp'), /path or hidden characters/);
  assert.throws(() => uploadName('%E0%A4%A'), /not valid URL encoding/);
  assert.equal(uploadExtension('x.PDF'), '.pdf');
  assert.equal(uploadExtension('x.p df'), '');
  assert.equal(uploadExtension('x.'), '');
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
  /** @type {string[]} */
  const outboundFilePaths = [];
  const send = app.chat.send.bind(app.chat);
  app.chat.send = (from, text, conversationId, meta = {}) => {
    for (const file of meta.files ?? []) outboundFilePaths.push(String(file.path));
    return send(from, text, conversationId, meta);
  };
  app.runner.holdTurns = true;
  app.store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  app.store.createAgent({ id: 'worker', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  app.store.createAgent({ id: 'source-only', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  app.store.createAgent({ id: 'outsider', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  app.store.createConversation({ id: 'worker-room', kind: 'room', name: 'Worker room', members: ['lead', 'worker'] });
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const user = userHeaders(app);
  const workerHeaders = { Authorization: `Bearer ${app.identity.issue('worker')}` };
  const sourceOnlyHeaders = { Authorization: `Bearer ${app.identity.issue('source-only')}` };
  const outsiderHeaders = { Authorization: `Bearer ${app.identity.issue('outsider')}` };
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
  assert.equal(
    (
      await call('/api/messages', {
        method: 'POST',
        headers: { ...agentHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'dm-lead',
          text: 'Attach a file',
          uploads: ['00000000-0000-4000-8000-000000000001'],
        }),
      })
    ).status,
    403,
  );
  assert.equal((await sendUpload('../secret.txt', bytes)).status, 400);
  assert.equal((await sendUpload('large.bin', Buffer.alloc(MAX_UPLOAD_BYTES + 1))).status, 413);

  const uploadResponse = await sendUpload('quarter plan.txt', bytes);
  assert.equal(uploadResponse.status, 201);
  const staged = await uploadResponse.json();
  assert.deepEqual(Object.keys(staged), ['id']);
  const uploadsDirectory = join(dataDir, 'uploads');
  const stagedDirectory = join(uploadsDirectory, 'staging');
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
  const attachedDay = message.files[0].key.split('/')[0];
  assert.deepEqual(message.files, [
    {
      name: 'quarter plan.txt',
      bytes: bytes.length,
      key: `${attachedDay}/${staged.id}.txt`,
      path: join(uploadsDirectory, attachedDay, `${staged.id}.txt`),
    },
  ]);
  assert.equal(app.store.inbox('lead').at(-1).files[0].path, message.files[0].path);
  await assert.rejects(readFile(stagedPath), { code: 'ENOENT' });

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
        headers: workerHeaders,
      })
    ).status,
    404,
  );
  assert.equal((await call(`/api/messages/${message.id}/files/1`, { headers: agentHeaders })).status, 200);
  assert.equal((await call(`/api/messages/${message.id}`, { headers: workerHeaders })).status, 404);
  const sourceOnlyUpload = await (await sendUpload('source-only.txt', bytes)).json();
  const sourceOnlyMessageResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'dm-source-only',
      text: '@source-only This file is visible to its direct agent',
      uploads: [sourceOnlyUpload.id],
    }),
  });
  assert.equal(sourceOnlyMessageResponse.status, 201);
  const sourceOnlyMessage = await sourceOnlyMessageResponse.json();
  const targetMessageCount = app.store.messages(100, 'worker-room').length;
  const unauthorizedTargetForward = await call('/api/messages', {
    method: 'POST',
    headers: { ...sourceOnlyHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@worker This sender cannot post to the target',
      attachFrom: [{ messageId: sourceOnlyMessage.id }],
    }),
  });
  assert.equal(unauthorizedTargetForward.status, 403);
  assert.equal(app.store.messages(100, 'worker-room').length, targetMessageCount);
  const unauthorizedForward = await call('/api/messages', {
    method: 'POST',
    headers: { ...workerHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@lead This sender cannot see the source',
      attachFrom: [{ messageId: message.id }],
    }),
  });
  assert.equal(unauthorizedForward.status, 404);
  const outOfRangeForward = await call('/api/messages', {
    method: 'POST',
    headers: { ...agentHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@worker The file index is out of range',
      attachFrom: [{ messageId: message.id, index: 2 }],
    }),
  });
  assert.equal(outOfRangeForward.status, 404);
  assert.equal(app.store.messages(100, 'worker-room').length, targetMessageCount);
  const forwardedResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...agentHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@worker Here is the file',
      attachFrom: [{ messageId: message.id }],
    }),
  });
  assert.equal(forwardedResponse.status, 201);
  const forwardedMessage = await forwardedResponse.json();
  assert.deepEqual(forwardedMessage.files, [message.files[0]]);
  assert.equal(outboundFilePaths.at(-1), message.files[0].path);
  const ircLine = plainMessageText({
    id: forwardedMessage.id,
    text: forwardedMessage.text,
    files: forwardedMessage.files.map((file) => ({ ...file, path: outboundFilePaths.at(-1) })),
  });
  assert.match(ircLine, /uploads/);
  assert.doesNotMatch(ircLine, /undefined/);
  assert.deepEqual(app.store.inbox('worker').at(-1).files, forwardedMessage.files);
  const forwardedFile = await call(`/api/messages/${forwardedMessage.id}/files/1`, { headers: workerHeaders });
  assert.equal(forwardedFile.status, 200);
  assert.equal(Buffer.from(await forwardedFile.arrayBuffer()).toString(), bytes.toString());
  assert.equal((await call(`/api/messages/${forwardedMessage.id}/files/1`, { headers: outsiderHeaders })).status, 404);
  const workerHistory = await call('/api/conversations/worker-room/messages?limit=20', { headers: workerHeaders });
  assert.equal(workerHistory.status, 200);
  assert.deepEqual((await workerHistory.json()).messages.at(-1).files, forwardedMessage.files);
  const dashboardMessage = await call(`/api/messages/${forwardedMessage.id}`, { headers: workerHeaders });
  assert.deepEqual((await dashboardMessage.json()).files, forwardedMessage.files);
  const downloadedForward = join(dataDir, 'forwarded-worker-file.txt');
  assert.match(
    await main(['file', '--message', String(forwardedMessage.id), '--out', downloadedForward], {
      MU_URL: url,
      MU_AGENT_ID: 'worker',
      MU_TOKEN: app.identity.issue('worker'),
    }),
    new RegExp(`Saved file 1 of message #${forwardedMessage.id} \\(quarter plan\\.txt, ${bytes.length} B\\)`),
  );
  assert.deepEqual(await readFile(downloadedForward), bytes);

  const missingUpload = await (await sendUpload('missing.txt', bytes)).json();
  const missingSourceResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'dm-lead',
      text: '@lead This file will disappear',
      uploads: [missingUpload.id],
    }),
  });
  assert.equal(missingSourceResponse.status, 201);
  const missingSource = await missingSourceResponse.json();
  await rm(missingSource.files[0].path);
  const missingForward = await call('/api/messages', {
    method: 'POST',
    headers: { ...agentHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@worker The missing file cannot be forwarded',
      attachFrom: [{ messageId: missingSource.id }],
    }),
  });
  assert.equal(missingForward.status, 404);
  assert.equal(app.store.messages(100, 'worker-room').length, targetMessageCount + 1);
  const downloadedFile = join(dataDir, 'downloaded-file.txt');
  assert.match(
    await main(['file', '--message', String(message.id), '--out', downloadedFile], {
      MU_URL: url,
      MU_AGENT_ID: 'lead',
      MU_TOKEN: app.identity.issue('lead'),
    }),
    new RegExp(`Saved file 1 of message #${message.id} \\(quarter plan\\.txt, ${bytes.length} B\\)`),
  );
  assert.deepEqual(await readFile(downloadedFile), bytes);
  assert.equal((await lstat(downloadedFile)).mode & 0o777, 0o600);
  await assert.rejects(
    main(['file', '--message', String(message.id), '--out', downloadedFile], {
      MU_URL: url,
      MU_AGENT_ID: 'lead',
      MU_TOKEN: app.identity.issue('lead'),
    }),
    /exists; give --out a new file name/,
  );
  const unauthorizedDownload = join(dataDir, 'unauthorized-file.txt');
  await assert.rejects(
    main(['file', '--message', String(message.id), '--out', unauthorizedDownload], {
      MU_URL: url,
      MU_AGENT_ID: 'worker',
      MU_TOKEN: app.identity.issue('worker'),
    }),
    /Unknown message/,
  );
  await assert.rejects(readFile(unauthorizedDownload), { code: 'ENOENT' });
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
  const forwardedImageResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...agentHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@worker Here is the image',
      attachFrom: [{ messageId: attachedImageMessage.id, index: 1 }],
      images: [{ data: image.toString('base64') }],
    }),
  });
  assert.equal(forwardedImageResponse.status, 201);
  const forwardedImageMessage = await forwardedImageResponse.json();
  assert.equal(forwardedImageMessage.files[0].name, 'Image 1.png');
  assert.equal(forwardedImageMessage.files[1].key, attachedImageMessage.files[0].key);
  assert.deepEqual(
    forwardedImageMessage.images.map(({ name }) => name),
    ['Image 1.png', 'chart.png'],
  );
  assert.deepEqual(app.store.messageImage(forwardedImageMessage.id, 2), image);
  const forwardedImage = await call(`/api/messages/${forwardedImageMessage.id}/images/2`, { headers: workerHeaders });
  assert.deepEqual(Buffer.from(await forwardedImage.arrayBuffer()), image);

  const manyImageUploads = await Promise.all(
    Array.from({ length: MAX_IMAGES + 1 }, (_, index) => sendUpload(`image-${index}.png`, image)),
  );
  const imageIds = await Promise.all(manyImageUploads.map((response) => response.json().then(({ id }) => id)));
  const manyImages = await call('/api/messages', {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'dm-lead', text: '@lead inspect these', uploads: imageIds }),
  });
  assert.equal(manyImages.status, 201);
  const manyImageMessage = await manyImages.json();
  assert.equal(manyImageMessage.images.length, MAX_IMAGES);
  assert.equal(manyImageMessage.files.length, MAX_IMAGES + 1);
  assert.equal(manyImageMessage.files.at(-1).name, 'image-4.png');
  assert.equal(manyImageMessage.files.at(-1).image, undefined);
  const allForwardedResponse = await call('/api/messages', {
    method: 'POST',
    headers: { ...agentHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: 'worker-room',
      text: '@worker Here are all five files',
      attachFrom: [{ messageId: manyImageMessage.id }],
    }),
  });
  assert.equal(allForwardedResponse.status, 201);
  const allForwardedMessage = await allForwardedResponse.json();
  assert.deepEqual(
    allForwardedMessage.files.map(({ key }) => key),
    manyImageMessage.files.map(({ key }) => key),
  );
  assert.equal(allForwardedMessage.images.length, MAX_IMAGES);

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
  await assert.rejects(readFile(join(stagedDirectory, removable.id)), {
    code: 'ENOENT',
  });

  const externalPath = join(dataDir, 'outside-upload.txt');
  await writeFile(externalPath, bytes);
  const activeUploads = app.store.uploads;
  app.store.uploads = null;
  const unsafe = app.store.addMessage('unsafe-path', 'user', 'Inspect this record.', 'dm-lead', {
    files: [{ name: 'outside.txt', bytes: bytes.length, path: externalPath }],
    images: [{ type: 'image/png', width: 3, height: 2, bytes: 42, data: pngImage(3, 2), path: externalPath }],
  });
  app.store.uploads = activeUploads;
  assert.equal((await call(`/api/messages/${unsafe.id}/files/1`)).status, 404);
  assert.equal((await call(`/api/messages/${unsafe.id}/images/1`)).status, 404);
  assert.equal(app.store.messageImage(unsafe.id, 1), null);

  const missingKey = `${attachedDay}/00000000-0000-4000-8000-000000000003.txt`;
  const missing = app.store.addMessage('missing-upload', 'user', 'A file is missing.', 'dm-lead', {
    files: [{ name: 'missing.txt', bytes: 42, key: missingKey }],
    images: [{ type: 'image/png', width: 3, height: 2, bytes: 42, key: missingKey }],
  });
  assert.equal((await call(`/api/messages/${missing.id}/files/1`)).status, 404);
  assert.equal((await call(`/api/messages/${missing.id}/images/1`)).status, 404);
  assert.equal(app.store.messageImage(missing.id, 1), null);
});

test('upload storage classifies still images, adds safe extensions and refuses symlinks', async (t) => {
  const dataDir = await shortTempDir(t, 'uploads-store');
  const store = new UploadStore(dataDir);
  await store.initialize();
  const image = pngImage(4, 3);
  const staged = await store.stage(image, 'chart.png');
  assert.deepEqual(staged.image, { type: 'image/png', width: 4, height: 3, bytes: image.length });
  assert.equal(staged.name, 'chart.png');
  const [attached] = await store.attach([staged]);
  assert.equal(attached.path.split('/').at(-1), `${staged.id}.png`);
  assert.deepEqual(await store.read(attached.key), image);
  assert.deepEqual(store.readSync(attached.key), image);
  const pdf = await store.stage(Buffer.from('%PDF sample'), 'x.PDF');
  const [attachedPdf] = await store.attach([pdf]);
  assert.equal(attachedPdf.path.split('/').at(-1), `${pdf.id}.pdf`);
  const noExtension = await store.stage(Buffer.from('sample'), 'x.p df');
  const [attachedWithoutExtension] = await store.attach([noExtension]);
  assert.equal(attachedWithoutExtension.path.split('/').at(-1), noExtension.id);

  const outside = join(dataDir, 'outside.txt');
  await writeFile(outside, bytes);
  const symlinkKey = `${attached.key.split('/')[0]}/00000000-0000-4000-8000-000000000002.txt`;
  await symlink(outside, store.pathFor(symlinkKey));
  await assert.rejects(store.read(symlinkKey), { status: 404 });
  assert.throws(() => store.readSync(symlinkKey), { status: 404 });
  await assert.rejects(() => store.readPath(outside), { status: 404 });
  assert.throws(() => store.readPathSync(outside), { status: 404 });
  await assert.rejects(store.read('../outside.txt'), { status: 404 });
  assert.throws(() => store.readSync('../outside.txt'), { status: 404 });
});

test('upload staging removes abandoned files on restart, preserves attached files and enforces pending limits', async (t) => {
  const dataDir = await shortTempDir(t, 'uploads-staging');
  const store = new UploadStore(dataDir, { maxPendingUploads: 2, maxPendingBytes: 4 });
  await store.initialize();
  const abandoned = await store.stage(Buffer.from('a'), 'abandoned.txt');
  const pending = await store.stage(Buffer.from('bc'), 'kept.txt');
  await assert.rejects(store.stage(Buffer.from('d'), 'over-count.txt'), { status: 413 });
  await assert.rejects(store.stage(Buffer.from('cde'), 'over-bytes.txt'), { status: 413 });
  const [attached] = await store.attach([pending]);
  store.consume([pending.id]);

  const restarted = new UploadStore(dataDir, { maxPendingUploads: 2, maxPendingBytes: 4 });
  await restarted.initialize();
  await assert.rejects(readFile(abandoned.stagingPath), { code: 'ENOENT' });
  await assert.rejects(() => restarted.readPath(abandoned.stagingPath), { status: 404 });
  assert.equal((await restarted.read(attached.key)).toString(), 'bc');
});

test('a new upload drops staged files older than an hour before enforcing pending limits', async (t) => {
  const dataDir = await shortTempDir(t, 'uploads-expiry');
  const store = new UploadStore(dataDir, { maxPendingUploads: 1, maxPendingBytes: 10 });
  await store.initialize();
  const stale = await store.stage(Buffer.from('old'), 'old.txt');
  const entry = store.pending.get(stale.id);
  assert.ok(entry);
  entry.createdAt = Date.now() - MAX_PENDING_AGE_MS - 1;

  const fresh = await store.stage(Buffer.from('new'), 'new.txt');

  assert.deepEqual([...store.pending.keys()], [fresh.id]);
  assert.equal(store.pendingBytes, 3);
  await assert.rejects(readFile(stale.stagingPath), { code: 'ENOENT' });
});

test('a failed post restores staged uploads for a retry', async (t) => {
  const port = await freePort();
  const dataDir = await shortTempDir(t, 'uploads-restore');
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir,
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  app.runner.holdTurns = true;
  app.store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const user = userHeaders(app);
  const stagedResponse = await fetch(`${url}/api/uploads`, {
    method: 'POST',
    headers: { ...user, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('notes.txt') },
    body: Buffer.from('hello'),
  });
  assert.equal(stagedResponse.status, 201);
  const staged = await stagedResponse.json();
  const post = (text) =>
    fetch(`${url}/api/messages`, {
      method: 'POST',
      headers: { ...user, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'dm-lead', text, uploads: [staged.id] }),
    });
  const uploadsDirectory = join(dataDir, 'uploads');
  const stagingDirectory = join(uploadsDirectory, 'staging');

  const failed = await post('@ghost look');
  assert.equal(failed.status, 400);
  assert.deepEqual(await readdir(stagingDirectory), [staged.id]);
  const dayDirectories = (await readdir(uploadsDirectory)).filter((name) => name !== 'staging');
  assert.equal(dayDirectories.length, 1);
  assert.deepEqual(await readdir(join(uploadsDirectory, dayDirectories[0])), []);

  const retried = await post('@lead look');
  assert.equal(retried.status, 201);
  const message = await retried.json();
  assert.deepEqual(await readFile(message.files[0].path), Buffer.from('hello'));
  assert.deepEqual(await readdir(stagingDirectory), []);
});

test('messages and inbox keep a bad upload reference unavailable per file', async (t) => {
  const dataDir = await shortTempDir(t, 'uploads-bad-reference');
  const uploads = new UploadStore(dataDir);
  await uploads.initialize();
  const store = new Store(':memory:', { uploads });
  t.after(() => store.close());
  store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  const goodKey = '2026-12-15/00000000-0000-4000-8000-000000000002.txt';
  const imageData = pngImage(3, 2);
  const message = store.addMessage('bad-upload-reference', 'user', '@lead inspect these', 'dm-lead', {
    files: [
      { name: 'broken.txt', bytes: 5, key: '2026-12-15/00000000-0000-4000-8000-000000000001.txt' },
      { name: 'good.txt', bytes: 4, key: goodKey },
    ],
    images: [
      {
        type: 'image/png',
        width: 3,
        height: 2,
        bytes: imageData.length,
        data: imageData,
        name: 'broken.png',
        key: '2026-12-15/00000000-0000-4000-8000-000000000003.png',
      },
    ],
  });
  const row = store.db.prepare('SELECT data FROM messages WHERE id=?').get(message.id);
  if (!row || typeof row.data !== 'string') throw new Error('Stored message was not found');
  const stored = JSON.parse(row.data);
  stored.files[0].key = 'bad-reference';
  stored.images[0].key = 'bad-reference';
  store.db.prepare('UPDATE messages SET data=? WHERE id=?').run(JSON.stringify(stored), message.id);
  store.db
    .prepare('INSERT INTO message_images (message_id,position,data) VALUES (?,?,?)')
    .run(message.id, 1, imageData);

  const reads = [store.messages(10, 'dm-lead')[0], store.inbox('lead')[0]];
  for (const read of reads) {
    assert.equal(read.id, message.id);
    assert.deepEqual(read.files[0], { name: 'broken.txt', bytes: 5, unavailable: true });
    assert.deepEqual(read.files[1], { name: 'good.txt', bytes: 4, key: goodKey, path: uploads.pathFor(goodKey) });
    assert.deepEqual(read.images[0], {
      type: 'image/png',
      width: 3,
      height: 2,
      bytes: imageData.length,
      name: 'broken.png',
      unavailable: true,
    });
    assert.match(filePlaceholder(read.files[0], read.id, 1), /unavailable/);
    assert.equal(store.messageImage(read.id, 1), null);
  }
});
