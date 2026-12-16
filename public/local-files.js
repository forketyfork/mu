import { localPathName } from './model.js';

const CACHE_MS = 30_000;
// The service answers for at most this many paths at once.
const BATCH = 50;

const node = (document, tag, className, text) => {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

/**
 * Chips for the local files and folders that a message names. A path in a message is only text until the service
 * confirms that it exists, so a word such as `/start` or `/api/state` is never turned into a control. The name opens
 * the item with its default application when the service allows that for its type, and the lens reveals it in Finder;
 * the service makes every decision again when the click arrives. See "Local file links" in docs/architecture.md.
 * @param {object} options
 * @param {(path: string, options: { method: string, body: string }) => Promise<any>} options.request
 * @param {(message: string) => void} options.onError
 * @param {() => number} [options.now]
 */
export function createLocalFileLinks({ request, onError, now = Date.now }) {
  let supported = true;
  /** @type {Map<string, { at: number, info: any }>} */
  const known = new Map();
  /** @type {Map<string, Element[]>} Placeholders that wait for the answer about a path. */
  const waiting = new Map();
  let scheduled = false;

  const post = (path, input) => request(path, { method: 'POST', body: JSON.stringify(input) });

  function chip(document, info) {
    const name = localPathName(info.path);
    const wrapper = node(document, 'span', `local-file local-file-${info.kind}`);
    const act = (action) => async () => {
      try {
        await post('/api/local-files/open', { path: info.path, action });
      } catch (error) {
        onError(`Could not ${action === 'open' ? 'open' : 'reveal'} ${name}: ${error.message}`);
      }
    };
    let label;
    if (info.openable) {
      label = /** @type {HTMLButtonElement} */ (node(document, 'button', 'local-file-name', name));
      label.type = 'button';
      label.title = info.path;
      label.addEventListener('click', () => void act('open')());
    } else {
      label = node(document, 'span', 'local-file-name local-file-name-reveal-only', name);
      label.title = `${info.path}\nMu does not open it: ${info.reason}. Reveal it in Finder instead.`;
    }
    const reveal = /** @type {HTMLButtonElement} */ (node(document, 'button', 'local-file-reveal', '🔎'));
    reveal.type = 'button';
    reveal.title = `Reveal in Finder: ${info.path}`;
    reveal.setAttribute('aria-label', `Reveal ${name} in Finder`);
    reveal.addEventListener('click', () => void act('reveal')());
    wrapper.append(label, reveal);
    return wrapper;
  }

  function settle(path, info) {
    for (const placeholder of waiting.get(path) ?? []) {
      if (info) placeholder.replaceWith(chip(placeholder.ownerDocument, info));
      else placeholder.replaceWith(...placeholder.childNodes);
    }
    waiting.delete(path);
  }

  async function flush() {
    scheduled = false;
    const paths = [...waiting.keys()];
    for (let start = 0; start < paths.length; start += BATCH) {
      const batch = paths.slice(start, start + BATCH);
      try {
        const answer = await post('/api/local-files/check', { paths: batch });
        if (!answer.supported) supported = false;
        batch.forEach((path, index) => {
          const info = answer.supported ? (answer.files[index] ?? null) : null;
          known.set(path, { at: now(), info });
          settle(path, info);
        });
      } catch (error) {
        for (const path of batch) {
          known.set(path, { at: now(), info: null });
          settle(path, null);
        }
        onError(`Could not check the file paths in the messages: ${error.message}`);
      }
    }
  }

  return {
    /**
     * @param {string} path
     * @param {Node} original the text or code the path stands in, which stays when the path names nothing
     * @returns {Element | null}
     */
    resolvePath(path, original) {
      if (!supported) return null;
      const document = original.ownerDocument;
      const cached = known.get(path);
      if (cached && now() - cached.at < CACHE_MS) return cached.info ? chip(document, cached.info) : null;
      const placeholder = node(document, 'span', 'local-file-pending');
      placeholder.append(original);
      if (!waiting.has(path)) waiting.set(path, []);
      waiting.get(path)?.push(placeholder);
      if (!scheduled) {
        scheduled = true;
        // The paths of everything that a render builds in one go go out in one request.
        queueMicrotask(() => void flush());
      }
      return placeholder;
    },
  };
}
