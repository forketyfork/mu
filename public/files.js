import { formatBytes } from './model.js';

const node = (document, tag, className, text) => {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

/**
 * Generic files of chat messages. The API requires the reader's credential, so a link cannot fetch a file directly.
 * @param {object} options
 * @param {Document} options.document
 * @param {Window & typeof globalThis} options.window
 * @param {(path: string) => Promise<Blob>} options.fetchFile
 */
export function createMessageFiles({ document, window, fetchFile }) {
  /** @param {any} message */
  function element(message) {
    const files = (message.files ?? []).map((file, index) => ({ file, index })).filter(({ file }) => !file.image);
    if (!files.length) return null;
    const list = node(document, 'ul', 'message-files');
    for (const { file, index } of files) {
      const item = node(document, 'li', 'message-file');
      const suffix = file.name.split('.').at(-1);
      item.append(
        node(
          document,
          'span',
          'message-file-type',
          suffix && suffix !== file.name ? suffix.slice(0, 5).toUpperCase() : 'FILE',
        ),
        node(document, 'span', 'message-file-name', file.name),
        node(document, 'span', 'message-file-size', formatBytes(file.bytes)),
      );
      const status = node(document, 'span', 'message-file-error');
      status.setAttribute('role', 'status');
      if (file.unavailable) {
        status.textContent = 'File unavailable';
        item.append(status);
      } else {
        const download = /** @type {HTMLButtonElement} */ (
          node(document, 'button', 'text-button message-file-download', 'Download')
        );
        download.type = 'button';
        download.setAttribute('aria-label', `Download ${file.name}`);
        const save = async () => {
          download.disabled = true;
          status.textContent = '';
          try {
            const blob = await fetchFile(`/api/messages/${message.id}/files/${index + 1}`);
            const url = window.URL.createObjectURL(blob);
            const link = /** @type {HTMLAnchorElement} */ (node(document, 'a', 'message-file-link'));
            link.href = url;
            link.download = file.name;
            link.hidden = true;
            document.body.append(link);
            link.click();
            link.remove();
            window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
          } catch (error) {
            status.textContent = `Could not download: ${error.message}`;
          } finally {
            download.disabled = false;
          }
        };
        download.addEventListener('click', () => void save());
        item.append(download, status);
      }
      list.append(item);
    }
    return list;
  }

  return { element };
}
