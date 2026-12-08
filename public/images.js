// Images of chat messages: the thumbnails under a message, the viewer that shows one large, and the pictures that the
// user adds to the composer before sending. The API serves a picture only with the user's credential, which an <img>
// cannot send, so the dashboard fetches each one and shows it from a blob: URL. See "Images in messages" in
// docs/architecture.md.
import { formatBytes } from './model.js';

// What the service takes; it reads the format from the bytes and refuses anything else, SVG included.
export const IMAGE_TYPES = Object.freeze({
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
});
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// The box a thumbnail fits in; the viewer shows the picture as large as the window allows.
const THUMBNAIL_WIDTH = 320;
const THUMBNAIL_HEIGHT = 240;
// The pictures the dashboard keeps after fetching them, so that a rebuilt chat does not fetch them again.
const CACHE_BYTES = 96 * 1024 * 1024;

/** @typedef {{ type: string, width: number, height: number, bytes: number }} ImageInfo */

/** "PNG, 1280×720, 230.4 KiB" @param {ImageInfo} image */
export const imageLabel = (image) =>
  `${IMAGE_TYPES[image.type] ?? image.type}, ${image.width}×${image.height}, ${formatBytes(image.bytes)}`;

/**
 * @param {Document} document
 * @param {string} tag
 * @param {string} className
 * @param {string} [text]
 */
function node(document, tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/**
 * Shows `blob` in `img`. The URL lives until the picture is decoded: the element keeps drawing it after that.
 * @param {Window & typeof globalThis} window
 * @param {HTMLImageElement} img
 * @param {Blob} blob
 */
function draw(window, img, blob) {
  const url = window.URL.createObjectURL(blob);
  const done = () => window.URL.revokeObjectURL(url);
  img.addEventListener('load', done, { once: true });
  img.addEventListener('error', done, { once: true });
  img.src = url;
}

/**
 * The pictures under messages and the viewer.
 * @param {object} options
 * @param {Document} options.document
 * @param {Window & typeof globalThis} options.window
 * @param {(path: string) => Promise<Blob>} options.fetchImage Reads a picture with the user's credential.
 */
export function createMessageImages({ document, window, fetchImage }) {
  /** "id/position" → the picture's bytes, oldest first. @type {Map<string, { blob: Promise<Blob>, bytes: number }>} */
  const cache = new Map();
  let cachedBytes = 0;
  const forget = (key) => {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    cachedBytes -= entry.bytes;
  };
  /**
   * @param {number} id
   * @param {number} position
   * @param {ImageInfo} image
   */
  const picture = (id, position, image) => {
    const key = `${id}/${position}`;
    const known = cache.get(key);
    if (known) {
      cache.delete(key);
      cache.set(key, known);
      return known.blob;
    }
    const blob = fetchImage(`/api/messages/${id}/images/${position}`);
    cache.set(key, { blob, bytes: image.bytes });
    cachedBytes += image.bytes;
    for (const old of cache.keys()) {
      if (cachedBytes <= CACHE_BYTES || old === key) break;
      forget(old);
    }
    // A picture that failed is fetched again the next time it is shown.
    blob.catch(() => cache.get(key)?.blob === blob && forget(key));
    return blob;
  };

  // Thumbnails load when they come near the visible part of the chat, so a long history does not fetch every picture.
  // A rebuilt chat drops tiles that never came near; each report of the observer, which every new tile gets once,
  // stops watching those, so the observer does not keep them.
  /** @type {Map<Element, () => void>} */
  const waiting = new Map();
  const observer =
    'IntersectionObserver' in window
      ? new window.IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const load = waiting.get(entry.target);
              observer.unobserve(entry.target);
              waiting.delete(entry.target);
              load?.();
            }
            for (const target of waiting.keys())
              if (!target.isConnected) {
                observer.unobserve(target);
                waiting.delete(target);
              }
          },
          { rootMargin: '800px 0px' },
        )
      : null;
  const whenNear = (element, load) => {
    if (!observer) return load();
    waiting.set(element, load);
    observer.observe(element);
  };

  /** @type {HTMLDialogElement | null} */
  let viewer = null;
  /** @type {{ message: any, index: number } | null} */
  let shown = null;

  function viewerElement() {
    if (viewer) return viewer;
    viewer = /** @type {HTMLDialogElement} */ (node(document, 'dialog', 'image-viewer'));
    viewer.setAttribute('aria-labelledby', 'image-viewer-caption');
    const bar = node(document, 'header', 'image-viewer-bar');
    const caption = node(document, 'p', 'image-viewer-caption');
    caption.id = 'image-viewer-caption';
    const button = (className, text, label, action) => {
      const element = /** @type {HTMLButtonElement} */ (node(document, 'button', className, text));
      element.type = 'button';
      element.setAttribute('aria-label', label);
      element.addEventListener('click', action);
      return element;
    };
    bar.append(
      caption,
      button('text-button image-viewer-previous', 'Previous', 'Show the previous image', () => step(-1)),
      button('text-button image-viewer-next', 'Next', 'Show the next image', () => step(1)),
      button('icon-button image-viewer-close', '×', 'Close the image', () => viewer.close()),
    );
    const stage = node(document, 'div', 'image-viewer-stage');
    const img = /** @type {HTMLImageElement} */ (node(document, 'img', 'image-viewer-image'));
    stage.append(img, node(document, 'p', 'image-viewer-error'));
    viewer.append(bar, stage);
    // A click on the backdrop, outside the picture and its bar, closes the viewer.
    viewer.addEventListener('click', (event) => {
      if (event.target === viewer || event.target === stage) viewer.close();
    });
    viewer.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') step(-1);
      else if (event.key === 'ArrowRight') step(1);
    });
    viewer.addEventListener('close', () => {
      shown = null;
      img.removeAttribute('src');
    });
    document.body.append(viewer);
    return viewer;
  }

  function step(delta) {
    if (!shown) return;
    const count = shown.message.images.length;
    if (count > 1) open(shown.message, (shown.index + delta + count) % count);
  }

  /**
   * Shows picture `index`, from 0, of `message` in the viewer.
   * @param {any} message
   * @param {number} index
   */
  function open(message, index) {
    const dialog = viewerElement();
    const image = message.images[index];
    const count = message.images.length;
    shown = { message, index };
    dialog.querySelector('.image-viewer-caption').textContent =
      `Image ${index + 1} of ${count} from ${message.from === 'user' ? 'you' : message.from} · ${imageLabel(image)}`;
    for (const control of dialog.querySelectorAll('.image-viewer-previous, .image-viewer-next'))
      /** @type {HTMLElement} */ (control).hidden = count < 2;
    const img = /** @type {HTMLImageElement} */ (dialog.querySelector('.image-viewer-image'));
    const error = dialog.querySelector('.image-viewer-error');
    img.removeAttribute('src');
    img.alt = `Image ${index + 1} of message #${message.id}`;
    img.width = image.width;
    img.height = image.height;
    error.textContent = '';
    if (!dialog.open) dialog.showModal();
    const current = shown;
    picture(message.id, index + 1, image).then(
      (blob) => shown === current && draw(window, img, blob),
      (failure) => {
        if (shown === current) error.textContent = `The image could not be loaded: ${failure.message}`;
      },
    );
  }

  /**
   * The thumbnails of a message's pictures; each opens the viewer.
   * @param {any} message
   */
  function element(message) {
    const list = node(document, 'div', 'message-images');
    const count = message.images.length;
    message.images.forEach((/** @type {ImageInfo} */ image, index) => {
      const tile = /** @type {HTMLButtonElement} */ (node(document, 'button', 'message-image'));
      tile.type = 'button';
      tile.dataset.image = `${message.id}/${index + 1}`;
      const label = `Image ${index + 1} of ${count}: ${imageLabel(image)}`;
      tile.setAttribute('aria-label', `Open ${label}`);
      tile.title = label;
      // The thumbnail takes its final size before the picture arrives, so the chat does not jump when it loads.
      const scale = Math.min(1, THUMBNAIL_WIDTH / image.width, THUMBNAIL_HEIGHT / image.height);
      const img = /** @type {HTMLImageElement} */ (node(document, 'img', 'message-image-picture'));
      img.alt = '';
      img.style.width = `${Math.max(1, Math.round(image.width * scale))}px`;
      img.style.aspectRatio = `${image.width} / ${image.height}`;
      tile.append(img);
      tile.addEventListener('click', () => open(message, index));
      whenNear(tile, () =>
        picture(message.id, index + 1, image).then(
          (blob) => draw(window, img, blob),
          (failure) => {
            tile.classList.add('failed');
            tile.append(node(document, 'span', 'message-image-error', `Not loaded: ${failure.message}`));
          },
        ),
      );
      list.append(tile);
    });
    return list;
  }

  return { element, open };
}

/**
 * Reads a file as base64, as a message request carries a picture.
 * @param {Window & typeof globalThis} window
 * @param {Blob} file
 * @returns {Promise<string>}
 */
function base64(window, file) {
  return new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * The pictures that the user added to the composer, by conversation, as its draft text is. They stay in this page
 * only, until the message that carries them is sent.
 * @param {object} options
 * @param {Document} options.document
 * @param {Window & typeof globalThis} options.window
 * @param {HTMLElement} options.strip The list that previews the pictures of the shown conversation.
 * @param {() => string | null} options.conversation The conversation that the composer writes to.
 * @param {() => void} options.onChange
 * @param {(message: string) => void} options.onError Shows why a file was not added, or clears that with ''.
 */
export function createComposerImages({ document, window, strip, conversation, onChange, onError }) {
  /** @type {Map<string, { file: File, url: string }[]>} */
  const pending = new Map();
  // The conversation whose pictures the strip shows.
  /** @type {string | null} */
  let shown = null;

  function render() {
    shown = conversation();
    const list = (shown && pending.get(shown)) || [];
    strip.replaceChildren(
      ...list.map((entry, index) => {
        const item = node(document, 'li', 'composer-image');
        const img = /** @type {HTMLImageElement} */ (node(document, 'img', 'composer-image-picture'));
        img.src = entry.url;
        img.alt = '';
        const name = entry.file.name || `Image ${index + 1}`;
        const remove = /** @type {HTMLButtonElement} */ (node(document, 'button', 'composer-image-remove', '×'));
        remove.type = 'button';
        remove.setAttribute('aria-label', `Remove ${name}`);
        remove.addEventListener('click', () => {
          removeEntry(entry);
          strip.closest('form')?.querySelector('textarea')?.focus();
        });
        item.append(
          img,
          node(
            document,
            'span',
            'composer-image-name',
            `${name} · ${IMAGE_TYPES[entry.file.type]} · ${formatBytes(entry.file.size)}`,
          ),
          remove,
        );
        return item;
      }),
    );
    strip.hidden = !list.length;
  }

  function removeEntry(entry) {
    const id = conversation();
    const list = (pending.get(id) ?? []).filter((item) => item !== entry);
    window.URL.revokeObjectURL(entry.url);
    if (list.length) pending.set(id, list);
    else pending.delete(id);
    render();
    onChange();
  }

  return {
    /**
     * Adds the pictures among `files` to the shown conversation's message; says why it leaves out any other.
     * @param {Iterable<File>} files
     */
    add(files) {
      const id = conversation();
      if (!id) return;
      const list = pending.get(id) ?? [];
      const refused = [];
      for (const file of files) {
        const name = file.name || 'The pasted file';
        if (!Object.hasOwn(IMAGE_TYPES, file.type)) refused.push(`${name} is not a PNG, JPEG, GIF or WebP image.`);
        else if (file.size > MAX_IMAGE_BYTES)
          refused.push(`${name} has ${formatBytes(file.size)}; an image holds at most 8 MiB.`);
        else if (list.length >= MAX_IMAGES) {
          refused.push(`A message holds at most ${MAX_IMAGES} images.`);
          break;
        } else list.push({ file, url: window.URL.createObjectURL(file) });
      }
      if (list.length) pending.set(id, list);
      render();
      onError(refused.join(' '));
      onChange();
    },
    /** Shows the pictures of the composer's conversation, after a switch to another one. */
    sync() {
      if (conversation() !== shown) render();
    },
    /**
     * The pictures of a conversation's message as the message request carries them, and the entries they come from,
     * which `sent` takes once the message is posted. Pictures added meanwhile stay for the next message.
     * @param {string} id
     */
    async payload(id) {
      const entries = [...(pending.get(id) ?? [])];
      const images = await Promise.all(entries.map(async ({ file }) => ({ data: await base64(window, file) })));
      return { entries, images };
    },
    /**
     * Drops the pictures that a posted message carried.
     * @param {string} id
     * @param {{ file: File, url: string }[]} entries
     */
    sent(id, entries) {
      const list = (pending.get(id) ?? []).filter((entry) => !entries.includes(entry));
      for (const { url } of entries) window.URL.revokeObjectURL(url);
      if (list.length) pending.set(id, list);
      else pending.delete(id);
      render();
      onChange();
    },
  };
}
