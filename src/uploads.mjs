import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkImage, MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, sniffImage, sizeLabel } from './images.mjs';
import { httpError as bad } from './http-error.mjs';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_MESSAGE_FILES = 10;
export const MAX_PENDING_UPLOADS = 50;
export const MAX_PENDING_BYTES = 200 * 1024 * 1024;
export const MAX_PENDING_AGE_MS = 60 * 60 * 1000;

// Reject invisible Unicode data as well as terminal controls and path separators in displayed names.
const HIDDEN_NAME_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\u{E0100}-\u{E01EF}]/u;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UPLOAD_KEY =
  /^(\d{4}-\d{2}-\d{2})\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\.([a-z0-9]{1,10}))?$/;
const unavailable = () => bad('Uploaded file is not available', 404);

/** @param {string} encoded */
export function uploadName(encoded) {
  let name;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    throw bad('The uploaded file name is not valid URL encoding');
  }
  name = name.normalize('NFC');
  if (
    !name.isWellFormed() ||
    !name.trim() ||
    [...name].length > 255 ||
    Buffer.byteLength(name) > 1024 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    HIDDEN_NAME_CHARACTER.test(name)
  )
    throw bad('A file name must contain 1–255 visible characters and cannot contain a path or hidden characters');
  return name;
}

/** @param {string} name */
export function uploadExtension(name) {
  const suffix = extname(name).slice(1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(suffix) ? `.${suffix}` : '';
}

function checkedName(name) {
  if (typeof name !== 'string' || !name.isWellFormed()) throw bad('The uploaded file name is not valid Unicode text');
  return uploadName(encodeURIComponent(name));
}

function checkedBytes(data) {
  if (!Buffer.isBuffer(data)) throw bad('An upload must contain file bytes');
  if (data.length > MAX_UPLOAD_BYTES)
    throw bad(`A file holds at most ${sizeLabel(MAX_UPLOAD_BYTES)}; this one has ${sizeLabel(data.length)}`, 413);
}

function imageInfo(data, name) {
  const found = sniffImage(data);
  if (
    !found ||
    found.animated ||
    data.length > MAX_IMAGE_BYTES ||
    !found.width ||
    !found.height ||
    found.width > MAX_IMAGE_SIDE ||
    found.height > MAX_IMAGE_SIDE
  )
    return null;
  return checkImage(data, name);
}

function pathReadError(error) {
  if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EMLINK'].includes(error?.code)) return unavailable();
  return new Error('Uploaded file could not be read', { cause: error });
}

/** Private on-disk files that a message can attach. Names never form part of a path. */
export class UploadStore {
  /**
   * @param {string} dataDir
   * @param {{maxPendingUploads?: number, maxPendingBytes?: number}} [limits]
   */
  constructor(dataDir, limits = {}) {
    this.directory = join(dataDir, 'uploads');
    this.stagingDirectory = join(this.directory, 'staging');
    /** @type {Map<string, StagedUpload>} */
    this.pending = new Map();
    this.pendingBytes = 0;
    this.maxPendingUploads = limits.maxPendingUploads ?? MAX_PENDING_UPLOADS;
    this.maxPendingBytes = limits.maxPendingBytes ?? MAX_PENDING_BYTES;
    this.initialized = false;
  }

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory()) throw new Error(`The uploads path ${this.directory} is not a plain directory`);
    await chmod(this.directory, 0o700);
    this.directory = await realpath(this.directory);
    this.stagingDirectory = join(this.directory, 'staging');
    await mkdir(this.stagingDirectory, { recursive: true, mode: 0o700 });
    const stagingInfo = await lstat(this.stagingDirectory);
    if (!stagingInfo.isDirectory())
      throw new Error(`The uploads staging path ${this.stagingDirectory} is not a plain directory`);
    await chmod(this.stagingDirectory, 0o700);
    for (const name of await readdir(this.stagingDirectory))
      await rm(join(this.stagingDirectory, name), { recursive: true, force: true });
    this.pending.clear();
    this.pendingBytes = 0;
    this.initialized = true;
  }

  /** @param {string} day */
  async dayDirectory(day) {
    const directory = join(this.directory, day);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory()) throw new Error(`The uploads path ${directory} is not a plain directory`);
    await chmod(directory, 0o700);
    return directory;
  }

  /** @param {string} key */
  pathFor(key) {
    const match = typeof key === 'string' && UPLOAD_KEY.exec(key);
    if (!match) throw unavailable();
    const date = new Date(`${match[1]}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) throw unavailable();
    const path = resolve(this.directory, ...key.split('/'));
    if (relative(this.directory, path).split(sep).join('/') !== key) throw unavailable();
    return path;
  }

  /** @param {string} path */
  keyFromPath(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw unavailable();
    const key = relative(this.directory, resolve(path)).split(sep).join('/');
    this.pathFor(key);
    return key;
  }

  /** @param {string} key */
  resolve(key) {
    const path = this.pathFor(key);
    try {
      const directoryInfo = lstatSync(dirname(path));
      if (!directoryInfo.isDirectory()) throw unavailable();
      const fileInfo = lstatSync(path);
      if (!fileInfo.isFile()) throw unavailable();
    } catch (error) {
      if (error.status) throw error;
      throw pathReadError(error);
    }
    return path;
  }

  /** @param {string} key */
  async read(key) {
    const path = this.resolve(key);
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!(await handle.stat()).isFile()) throw unavailable();
      return await handle.readFile();
    } catch (error) {
      if (error.status) throw error;
      throw pathReadError(error);
    } finally {
      await handle?.close();
    }
  }

  /** @param {string} key */
  readSync(key) {
    const path = this.resolve(key);
    let descriptor;
    try {
      descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!fstatSync(descriptor).isFile()) throw unavailable();
      return readFileSync(descriptor);
    } catch (error) {
      if (error.status) throw error;
      throw pathReadError(error);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  /** @param {string} path */
  readPathSync(path) {
    return this.readSync(this.keyFromPath(path));
  }

  /** @param {string} path */
  async readPath(path) {
    return this.read(this.keyFromPath(path));
  }

  /** @param {Buffer} data @param {string} name */
  async write(data, name) {
    checkedBytes(data);
    const cleanName = checkedName(name);
    const day = new Date().toISOString().slice(0, 10);
    const dayDirectory = await this.dayDirectory(day);
    const id = randomUUID();
    const key = `${day}/${id}${uploadExtension(cleanName)}`;
    const path = join(dayDirectory, `${id}${uploadExtension(cleanName)}`);
    await writeFile(path, data, { flag: 'wx', mode: 0o600 });
    const image = imageInfo(data, cleanName);
    return {
      id,
      name: cleanName,
      bytes: data.length,
      key,
      path,
      ...(image && { image: { type: image.type, width: image.width, height: image.height, bytes: image.bytes } }),
    };
  }

  /** @param {Buffer} data @param {string} name */
  async stage(data, name) {
    if (!this.initialized) throw new Error('UploadStore must be initialized before staging files');
    checkedBytes(data);
    const cleanName = checkedName(name);
    await this.dropStale();
    if (this.pending.size >= this.maxPendingUploads)
      throw bad(`Mu can stage at most ${this.maxPendingUploads} files; send or remove a staged file first`, 413);
    if (this.pendingBytes + data.length > this.maxPendingBytes)
      throw bad(`Mu can stage at most ${sizeLabel(this.maxPendingBytes)}; send or remove staged files first`, 413);

    const id = randomUUID();
    const stagingPath = join(this.stagingDirectory, id);
    const image = imageInfo(data, cleanName);
    const file = {
      id,
      name: cleanName,
      bytes: data.length,
      stagingPath,
      createdAt: Date.now(),
      ...(image && { image: { type: image.type, width: image.width, height: image.height, bytes: image.bytes } }),
    };
    this.pendingBytes += data.length;
    this.pending.set(file.id, file);
    try {
      await writeFile(stagingPath, data, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      this.pending.delete(file.id);
      this.pendingBytes -= data.length;
      try {
        await rm(stagingPath, { force: true });
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Upload staging failed and its partial file could not be removed',
          { cause: cleanupError },
        );
      }
      throw error;
    }
    return file;
  }

  async dropStale() {
    const cutoff = Date.now() - MAX_PENDING_AGE_MS;
    for (const file of this.pending.values()) {
      if (file.createdAt > cutoff) continue;
      await rm(file.stagingPath, { force: true });
      this.pending.delete(file.id);
      this.pendingBytes -= file.bytes;
    }
  }

  /** @param {unknown} ids */
  references(ids) {
    if (!Array.isArray(ids) || ids.length > MAX_MESSAGE_FILES || !ids.every((id) => typeof id === 'string'))
      throw bad(`uploads must be a list of at most ${MAX_MESSAGE_FILES} upload IDs`);
    if (new Set(ids).size !== ids.length) throw bad('An upload can be attached only once to a message');
    return ids.map((id) => {
      if (!UPLOAD_ID.test(id)) throw bad('An upload ID is not valid');
      const file = this.pending.get(id);
      if (!file) throw bad(`Upload ${id} is no longer available`, 404);
      return file;
    });
  }

  /** @param {StagedUpload[]} staged */
  async attach(staged) {
    const attached = [];
    try {
      for (const file of staged) {
        const day = new Date().toISOString().slice(0, 10);
        const dayDirectory = await this.dayDirectory(day);
        const extension = uploadExtension(file.name);
        const key = `${day}/${file.id}${extension}`;
        const path = join(dayDirectory, `${file.id}${extension}`);
        await rename(file.stagingPath, path);
        attached.push({
          id: file.id,
          name: file.name,
          bytes: file.bytes,
          key,
          path,
          ...(file.image && { image: file.image }),
        });
      }
      return attached;
    } catch (error) {
      try {
        await this.restore(attached);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          'Attaching uploads failed and staged files could not be restored',
          { cause: restoreError },
        );
      }
      if (error?.status) throw error;
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EMLINK'].includes(error?.code)) throw unavailable();
      if (error?.code) throw new Error('Uploaded files could not be attached', { cause: error });
      throw error;
    }
  }

  /** @param {UploadedFile[]} attached */
  async restore(attached) {
    for (const file of attached) {
      const staged = this.pending.get(file.id);
      if (!staged) throw new Error(`Staged upload ${file.id} is no longer available`);
      await rename(file.path, staged.stagingPath);
    }
  }

  /** @param {string[]} ids */
  consume(ids) {
    for (const id of ids) {
      const file = this.pending.get(id);
      if (!file) continue;
      this.pending.delete(id);
      this.pendingBytes -= file.bytes;
    }
  }

  /** @param {string} id */
  async discard(id) {
    if (!UPLOAD_ID.test(id)) throw bad('An upload ID is not valid');
    const file = this.pending.get(id);
    if (!file) throw bad(`Upload ${id} is no longer available`, 404);
    await rm(file.stagingPath);
    this.pending.delete(id);
    this.pendingBytes -= file.bytes;
  }
}

/** @typedef {{id: string, name: string, bytes: number, stagingPath: string, createdAt: number, image?: {type: string, width: number, height: number, bytes: number}}} StagedUpload */
/** @typedef {{id: string, name: string, bytes: number, key: string, path: string, image?: {type: string, width: number, height: number, bytes: number}}} UploadedFile */
/** @typedef {{name: string, bytes: number, key: string, path: string, image?: {type: string, width: number, height: number, bytes: number}}} StoredUploadReference */

/** @param {{name: string, bytes: number, path?: string, unavailable?: boolean}} file @param {number} [messageId] @param {number} [position] */
export const filePlaceholder = (file, messageId, position) =>
  `[Attached file ${JSON.stringify(file.name)} (${sizeLabel(file.bytes)}): ${
    file.unavailable ? 'unavailable' : JSON.stringify(file.path)
  }${
    file.unavailable || messageId === undefined || position === undefined
      ? ''
      : `; if this path is not readable, retrieve it with node "$MU_CLI" file --message ${messageId} --index ${position} --out FILE`
  }]`;
