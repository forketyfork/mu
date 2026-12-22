import { readFile } from 'node:fs/promises';

/**
 * The complete lines of a file that another process appends to, without their newlines; none when the file does not
 * exist yet. A reader can see part of a single append: Linux publishes a write page by page, so a long line can end at
 * a multiple of 4096 bytes for a moment. Text after the last newline is therefore a line that is still being written,
 * and it is left out until its newline is there.
 *
 * @param {string} file
 */
export async function readLines(file) {
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return [];
    throw error;
  }
  // Cut before decoding, because the incomplete line can end inside a character.
  const complete = bytes.subarray(0, bytes.lastIndexOf('\n') + 1).toString('utf8');
  return complete.split('\n').slice(0, -1);
}

/**
 * The records of a JSON Lines file that another process appends to. A complete line that is not JSON throws.
 *
 * @param {string} file
 */
export async function readJsonLines(file) {
  return (await readLines(file)).map((line) => JSON.parse(line));
}
