// Images of chat messages: still pictures that the user (or an agent) attaches to a message, which the dashboard shows
// under it and which the runner hands to the receiving agent's CLI as image input. The service reads the type and the
// size from the bytes themselves and never trusts a declared type. See "Images in messages" in docs/architecture.md.
import { httpError as bad } from './http-error.mjs';

// The formats that every image-taking CLI accepts (Claude Code, Codex, pi) and that browsers draw in <img>. SVG is
// not among them: it is a document that can carry script.
export const IMAGE_TYPES = Object.freeze({
  'image/png': { extension: 'png', name: 'PNG' },
  'image/jpeg': { extension: 'jpg', name: 'JPEG' },
  'image/gif': { extension: 'gif', name: 'GIF' },
  'image/webp': { extension: 'webp', name: 'WebP' },
});
export const MAX_IMAGES = 4;
// A full-screen Retina screenshot as PNG. Claude Code scales a large picture down before it sends it to its model, but
// Codex sends it and keeps it in its session file at its full size (see docs/harnesses.md).
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// The largest side the Claude API takes; it also bounds what a browser decodes for a picture that compresses well.
export const MAX_IMAGE_SIDE = 8000;
// A turn takes the images of the messages it carries; the runner starts another turn for messages beyond this.
export const MAX_TURN_IMAGES = 8;
// The images travel in a message request as base64, which needs four bytes for every three.
export const MAX_IMAGES_BODY_BYTES = MAX_IMAGES * Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

/** @typedef {{ type: string, width: number, height: number, bytes: number }} ImageInfo */
/** @typedef {ImageInfo & { data: Buffer }} ImageUpload */

const ascii = (bytes, offset, text) => bytes.toString('latin1', offset, offset + text.length) === text;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * PNG: the size is in IHDR, the first chunk. An APNG announces its frames with acTL before the first IDAT.
 * @param {Buffer} bytes
 */
function png(bytes) {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || !ascii(bytes, 12, 'IHDR')) return null;
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (type === 'acTL') return { type: 'image/png', animated: true, width: 0, height: 0 };
    if (type === 'IDAT')
      return { type: 'image/png', animated: false, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return null;
}

// Start-of-frame markers of JPEG, which carry the size; C4, C8 and CC share the range but are other segments.
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/**
 * JPEG: the segments before the scan, one of which is the frame header with the size.
 * @param {Buffer} bytes
 */
function jpeg(bytes) {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // Fill bytes before a marker.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Markers without a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (JPEG_FRAMES.has(marker)) {
      if (offset + 9 > bytes.length) return null;
      return {
        type: 'image/jpeg',
        animated: false,
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * GIF: the size is in the screen descriptor; a GIF with more than one image is an animation.
 * @param {Buffer} bytes
 */
function gif(bytes) {
  if (bytes.length < 13) return null;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  const table = (flags) => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  let offset = 13 + table(bytes[10]);
  let frames = 0;
  // Sub-blocks: a size byte, that many bytes, until a size of zero.
  const skipBlocks = () => {
    while (offset < bytes.length && bytes[offset] !== 0) offset += 1 + bytes[offset];
    offset += 1;
  };
  while (offset < bytes.length) {
    const introducer = bytes[offset];
    if (introducer === 0x3b) return { type: 'image/gif', animated: frames > 1, width, height };
    if (introducer === 0x21) {
      offset += 2;
      skipBlocks();
    } else if (introducer === 0x2c) {
      if (offset + 10 > bytes.length) return null;
      frames += 1;
      offset += 10 + table(bytes[offset + 9]) + 1;
      skipBlocks();
    } else return null;
  }
  return null;
}

/**
 * WebP: the first chunk says how the picture is coded and where its size is; VP8X flags an animation.
 * @param {Buffer} bytes
 */
function webp(bytes) {
  if (bytes.length < 30) return null;
  const chunk = bytes.toString('latin1', 12, 16);
  if (chunk === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return {
      type: 'image/webp',
      animated: false,
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return { type: 'image/webp', animated: false, width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X')
    return {
      type: 'image/webp',
      animated: Boolean(bytes[20] & 0x02),
      width: bytes.readUIntLE(24, 3) + 1,
      height: bytes.readUIntLE(27, 3) + 1,
    };
  return null;
}

/**
 * The format and size of a picture, read from its bytes; null when the bytes are none of the formats Mu takes, or
 * are cut off before their size.
 * @param {Buffer} bytes
 * @returns {{ type: string, animated: boolean, width: number, height: number } | null}
 */
export function sniffImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return png(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpeg(bytes);
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) return gif(bytes);
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return webp(bytes);
  return null;
}

const FORMATS = 'PNG, JPEG, GIF or WebP';

/**
 * One picture of a message, checked. `label` names it in an error, such as "Image 2".
 * @param {Buffer} data
 * @param {string} label
 * @returns {ImageUpload}
 */
export function checkImage(data, label) {
  if (!data.length) throw bad(`${label} is empty`);
  if (data.length > MAX_IMAGE_BYTES)
    throw bad(`${label} has ${data.length} bytes; an image holds at most ${MAX_IMAGE_BYTES / 1024 / 1024} MiB`, 413);
  const found = sniffImage(data);
  if (!found) throw bad(`${label} is not a ${FORMATS} image; Mu reads the format from the bytes, not from a name`);
  if (found.animated) throw bad(`${label} is an animated ${IMAGE_TYPES[found.type].name}; Mu takes still images`);
  if (!found.width || !found.height || found.width > MAX_IMAGE_SIDE || found.height > MAX_IMAGE_SIDE)
    throw bad(`${label} is ${found.width}×${found.height} pixels; each side must be 1–${MAX_IMAGE_SIDE} pixels`);
  return { type: found.type, width: found.width, height: found.height, bytes: data.length, data };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * The images that a request asks to attach: a list of `{ data }`, each data the picture as base64.
 * @param {unknown} input
 * @returns {ImageUpload[]}
 */
export function validateImages(input) {
  if (!Array.isArray(input) || !input.length || input.length > MAX_IMAGES)
    throw bad(`images must be a list of 1–${MAX_IMAGES} images`);
  return input.map((item, index) => {
    const label = `Image ${index + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw bad(`${label} must be an object with data`);
    const { data, ...rest } = /** @type {Record<string, unknown>} */ (item);
    const unknown = Object.keys(rest);
    if (unknown.length) throw bad(`${label} has no field ${unknown.map((key) => `"${key}"`).join(', ')}`);
    if (typeof data !== 'string' || data.length % 4 !== 0 || !BASE64.test(data))
      throw bad(`${label} must carry its bytes as base64 in data`);
    return checkImage(Buffer.from(data, 'base64'), label);
  });
}

// As the dashboard writes a size.
/** @param {number} bytes */
export const sizeLabel = (bytes) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

/**
 * What a picture is, in words: "Image 1 of 2: PNG, 1280×720, 230.4 KiB".
 * @param {ImageInfo} image
 * @param {number} index 1-based
 * @param {number} count
 */
export const imageSummary = (image, index, count) =>
  `Image ${index} of ${count}: ${IMAGE_TYPES[image.type]?.name ?? image.type}, ${image.width}×${image.height}, ${sizeLabel(image.bytes)}`;

/**
 * The line that stands for a picture where nobody sees it. With the message's ID, it names the command that saves the
 * picture; IRC gets the line before the message has an ID.
 * @param {{ id?: number }} message
 * @param {ImageInfo} image
 * @param {number} index 1-based
 * @param {number} count
 */
export const imagePlaceholder = (message, image, index, count) =>
  `[${imageSummary(image, index, count)}; open the message in the Mu dashboard to see it${message.id ? `, or save it with image --message ${message.id} --index ${index} --out FILE` : ''}]`;

/**
 * The short note on a message's pictures in a one-line excerpt of it, such as the messages before one to explain.
 * @param {{ id: number, images?: ImageInfo[] }} message
 */
export const imagesNote = (message) =>
  message.images?.length
    ? ` [${message.images.length === 1 ? '1 image' : `${message.images.length} images`}: save one with image --message ${message.id} --index N --out FILE]`
    : '';

/** The file name of a picture where Mu writes it for a CLI. @param {ImageInfo} image */
export const imageExtension = (image) => IMAGE_TYPES[image.type].extension;
