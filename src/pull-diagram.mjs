// What a Mermaid diagram in a PR analysis may say. The worker writes it from untrusted pull request content, and the
// frame draws it with Mermaid's strict security level inside a sandbox. This check keeps out what a reader could not
// take for a picture of the change: markup in labels, links and scripts, and settings that change how Mermaid runs.
// It does not parse Mermaid. A diagram that Mermaid cannot read is shown as an error in its place.
import { DIAGRAM_LIMITS } from '../public/pull-prose.js';
import { unseen } from './visual-spec.mjs';

const TYPES = [
  'flowchart',
  'graph',
  'sequenceDiagram',
  'classDiagram',
  'stateDiagram-v2',
  'stateDiagram',
  'erDiagram',
  'journey',
  'pie',
  'timeline',
  'mindmap',
  'gitGraph',
];

/** @type {[RegExp, string][]} */
const REFUSED = [
  [/^\s*%%\{/m, 'a %%{ directive, which changes how Mermaid runs'],
  [/<\s*[a-z/!?]/i, 'HTML in a label (use plain words, and quote a label that holds symbols)'],
  [/(^|;)\s*click\b/im, 'a click statement'],
  [/href|javascript:|:\/\/|url\s*\(|!\[/i, 'a link, an address or an image'],
  [/^\s*(```|~~~)/m, 'a code fence'],
];

/**
 * Throws an Error that tells the worker what to change.
 * @param {string} source
 */
export function checkDiagram(source) {
  if (source.length > DIAGRAM_LIMITS.chars)
    throw new Error(`A diagram holds up to ${DIAGRAM_LIMITS.chars} characters; split it or leave out detail`);
  const hidden = unseen(source, true);
  if (hidden) throw new Error(`A diagram holds a character that a reader does not see (${hidden})`);
  const first = source.split('\n').find((line) => line.trim() && !line.trim().startsWith('%%'));
  const type = first && TYPES.find((name) => new RegExp(`^\\s*${name}(?![\\w-])`).test(first));
  if (!type) throw new Error(`A diagram starts with one of ${TYPES.join(', ')}`);
  for (const [pattern, what] of REFUSED) if (pattern.test(source)) throw new Error(`A diagram cannot hold ${what}`);
}
