import { httpError as bad } from './http-error.mjs';
import { parseTime } from './reminders.mjs';

export const MAX_QUERY_LENGTH = 500;
export const DEFAULT_RESULTS = 20;
export const MAX_RESULTS = 100;

const SEARCHABLE = /[\p{L}\p{N}]/u;

/**
 * The FTS5 expression for a search query: every word must occur (an implicit AND), a quoted phrase must occur as
 * written, and a word that ends with `*` matches by prefix. Each term is quoted, so that punctuation in the query, such
 * as the hyphen in `task-1a2b3c4d`, and words such as AND or NEAR are searched for, not read as FTS5 syntax.
 * @param {unknown} query
 */
export function matchExpression(query) {
  if (typeof query !== 'string') throw bad('q must be a string');
  if (query.length > MAX_QUERY_LENGTH) throw bad(`q holds at most ${MAX_QUERY_LENGTH} characters`);
  const terms = [];
  // A NUL ends the string for SQLite, which would cut a quoted term open; control characters only separate words.
  for (const [, phrase, word] of query.replace(/\p{Cc}/gu, ' ').matchAll(/"([^"]*)"|(\S+)/g)) {
    const text = (phrase ?? word).replaceAll('"', '');
    if (!SEARCHABLE.test(text)) continue;
    const prefix = word !== undefined && text.endsWith('*');
    terms.push(`"${prefix ? text.slice(0, -1) : text}"${prefix ? '*' : ''}`);
  }
  if (!terms.length) throw bad('q needs at least one word to search for');
  return terms.join(' ');
}

/**
 * An instant for `since` and `until`: a date (midnight UTC), or a time with an offset or zone as reminders take it.
 * @param {unknown} value
 * @param {string} name
 */
export function searchInstant(value, name) {
  if (typeof value !== 'string') throw bad(`${name} must be a string`);
  const text = /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00Z` : value;
  try {
    return parseTime(text).dueAt;
  } catch (error) {
    throw bad(`${name}: ${error.message}`);
  }
}

/** @param {unknown} value @param {string} name */
export function searchLimit(value, name = 'limit') {
  if (value === undefined || value === null) return DEFAULT_RESULTS;
  const limit = Number(value);
  if (!/^\d+$/.test(String(value)) || limit < 1 || limit > MAX_RESULTS)
    throw bad(`${name} must be an integer from 1 to ${MAX_RESULTS}`);
  return limit;
}
