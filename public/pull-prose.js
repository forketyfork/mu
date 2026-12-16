// Prose of a PR analysis: a text field that may hold Mermaid diagrams between its sentences. A diagram is a fenced
// block on lines of its own:
//
//   Before, one path wrote the draft.
//   ```mermaid
//   flowchart LR
//     Editor --> Store
//   ```
//
// The service validates the text with these functions before it accepts a record, and the dashboard draws it with
// them. The module serves both, so it has no dependency on the browser.

export const DIAGRAM_LIMITS = Object.freeze({ chars: 2000, perField: 2, perRun: 10 });

const OPEN = /^```mermaid\s*$/;
const CLOSE = /^```\s*$/;

/**
 * Cuts a text into its sentences and diagrams. Text outside a diagram keeps its lines; a fence that never closes
 * stays text, and the service refuses such a record.
 * @param {string} text
 * @returns {({ type: 'text', text: string } | { type: 'mermaid', text: string })[]}
 */
export function splitProse(text) {
  const lines = text.split('\n');
  /** @type {({ type: 'text', text: string } | { type: 'mermaid', text: string })[]} */
  const parts = [];
  let words = [];
  const flush = () => {
    const joined = words.join('\n').trim();
    if (joined) parts.push({ type: 'text', text: joined });
    words = [];
  };
  // A search that found no closing fence found none after any later opening fence either, so it runs once.
  let closes = true;
  for (let index = 0; index < lines.length; index += 1) {
    if (closes && OPEN.test(lines[index])) {
      const end = lines.findIndex((line, at) => at > index && CLOSE.test(line));
      if (end !== -1) {
        flush();
        parts.push({ type: 'mermaid', text: lines.slice(index + 1, end).join('\n') });
        index = end;
        continue;
      }
      closes = false;
    }
    words.push(lines[index]);
  }
  flush();
  return parts;
}

/**
 * The text fields of a record that may hold diagrams: the sentences that explain, not titles, labels or terms.
 * @param {Record<string, any>} step
 * @returns {string[]}
 */
export function proseFields(step) {
  switch (step.kind) {
    case 'context':
      return Array.isArray(step.background) ? step.background : [];
    case 'claim':
    case 'concern':
    case 'architecture':
      return [step.why];
    case 'scenario':
      return [step.before, step.after];
    case 'check':
      return [step.why, step.action, step.expect];
    case 'route':
    case 'other':
      return [step.tests?.why, step.docs?.why];
    default:
      return [];
  }
}

/** The number of diagrams that a record holds. */
export function countDiagrams(step) {
  return proseFields(step)
    .filter((field) => typeof field === 'string')
    .reduce((sum, field) => sum + splitProse(field).filter((part) => part.type === 'mermaid').length, 0);
}

/**
 * Draws a prose field: one element for each paragraph and one for each diagram.
 * @template T
 * @param {string} text
 * @param {{ node: (tag: string, className: string, text: string) => T, diagram: (source: string) => T, tag?: string, className?: string }} options
 * @returns {T[]}
 */
export function proseNodes(text, { node, diagram, tag = 'p', className = '' }) {
  return splitProse(text).map((part) =>
    part.type === 'mermaid' ? diagram(part.text) : node(tag, className, part.text),
  );
}
