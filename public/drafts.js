// The unsent text of the message box, per conversation. It is kept in the tab's session storage, so it survives a reload,
// and two tabs, each with a message box of its own, do not overwrite each other's text or bring back what the other sent.
const PREFIX = 'mu:draft:';

/**
 * @param {object} options
 * @param {Storage} options.storage
 * @param {(message: string) => void} options.onError Tells the user that a reload would lose text, or clears that with ''.
 */
export function createDrafts({ storage, onError }) {
  /** @type {Map<string, string>} */
  const drafts = new Map();
  for (const key of Object.keys(storage))
    if (key.startsWith(PREFIX)) drafts.set(key.slice(PREFIX.length), storage.getItem(key) ?? '');

  // The conversation whose latest text the browser refused to store.
  /** @type {string | null} */
  let refused = null;
  /** @param {string} id */
  const stored = (id) => {
    if (refused !== id) return;
    refused = null;
    onError('');
  };

  /** @param {string} id */
  const get = (id) => drafts.get(id) ?? '';

  return {
    get,
    /**
     * Keeps the text of a conversation's message box; an empty text forgets the draft.
     * @param {string} id
     * @param {string} text
     */
    set(id, text) {
      if (text === get(id)) return;
      if (!text) {
        drafts.delete(id);
        storage.removeItem(PREFIX + id);
        stored(id);
        return;
      }
      drafts.set(id, text);
      try {
        storage.setItem(PREFIX + id, text);
        stored(id);
      } catch (error) {
        // The browser limits the storage of a page. The text is still in this page.
        refused = id;
        onError(`The browser could not store this draft, so a reload would lose its latest text: ${error.message}`);
      }
    },
  };
}
