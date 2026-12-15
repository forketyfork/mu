import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkImage, MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, sniffImage, sizeLabel } from './images.mjs';
import { httpError as bad } from './http-error.mjs';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_MESSAGE_FILES = 10;

// eslint-disable-next-line no-control-regex -- display names must not carry terminal controls or hidden direction marks
const CONTROL = /[\0-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
    CONTROL.test(name)
  )
    throw bad('A file name must contain 1–255 visible characters and cannot contain a path or control characters');
  return name;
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

/** Private on-disk files that a message can attach. Names never form part of a path. */
export class UploadStore {
  /** @param {string} dataDir */
  constructor(dataDir) {
    this.directory = join(dataDir, 'uploads');
    /** @type {Map<string, UploadedFile>} */
    this.pending = new Map();
  }

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory()) throw new Error(`The uploads path ${this.directory} is not a plain directory`);
    await chmod(this.directory, 0o700);
    this.directory = await realpath(this.directory);
  }

  /** @param {Buffer} data @param {string} name */
  async write(data, name) {
    if (!Buffer.isBuffer(data)) throw bad('An upload must contain file bytes');
    if (data.length > MAX_UPLOAD_BYTES)
      throw bad(`A file holds at most ${sizeLabel(MAX_UPLOAD_BYTES)}; this one has ${sizeLabel(data.length)}`, 413);
    const cleanName = uploadName(encodeURIComponent(name));
    const day = new Date().toISOString().slice(0, 10);
    const dayDirectory = join(this.directory, day);
    await mkdir(dayDirectory, { recursive: true, mode: 0o700 });
    const directoryInfo = await lstat(dayDirectory);
    if (!directoryInfo.isDirectory()) throw new Error(`The uploads path ${dayDirectory} is not a plain directory`);
    await chmod(dayDirectory, 0o700);
    const id = randomUUID();
    const path = join(dayDirectory, id);
    await writeFile(path, data, { flag: 'wx', mode: 0o600 });
    const image = imageInfo(data, cleanName);
    return {
      id,
      name: cleanName,
      bytes: data.length,
      path,
      ...(image && { image: { type: image.type, width: image.width, height: image.height, bytes: image.bytes } }),
    };
  }

  /** @param {Buffer} data @param {string} name */
  async stage(data, name) {
    const file = await this.write(data, name);
    this.pending.set(file.id, file);
    return file;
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

  /** @param {string[]} ids */
  consume(ids) {
    for (const id of ids) this.pending.delete(id);
  }

  /** @param {string} id */
  async discard(id) {
    if (!UPLOAD_ID.test(id)) throw bad('An upload ID is not valid');
    const file = this.pending.get(id);
    if (!file) throw bad(`Upload ${id} is no longer available`, 404);
    await rm(file.path);
    this.pending.delete(id);
  }
}

/** @typedef {{id: string, name: string, bytes: number, path: string, image?: {type: string, width: number, height: number, bytes: number}}} UploadedFile */

/** @param {{name: string, bytes: number, path: string}} file */
export const filePlaceholder = (file) =>
  `[Attached file ${JSON.stringify(file.name)} (${sizeLabel(file.bytes)}): ${JSON.stringify(file.path)}]`;
