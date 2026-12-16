import { missingNote } from './pull-angles.js';
import { proseNodes } from './pull-prose.js';

export function createContext({ node, button, flow, ask, addTab, diagram, mermaid, document }) {
  const panel = node('div', 'pr-angle pr-angle-context');
  panel.tabIndex = -1;
  addTab('Context', 'context', panel);
  let shown;
  let steps = [];
  let status = 'loading';

  function article(item) {
    const section = node('section', 'pr-angle-item');
    section.append(
      flow(
        node('h2', '', item.title),
        button('Ask about this', 'pr-action', () => ask(item)),
      ),
    );
    for (const paragraph of item.background)
      section.append(...proseNodes(paragraph, { node, diagram: (source) => mermaid(source, 'Diagram') }));
    if (item.terms.length) {
      const terms = node('dl', 'pr-terms');
      for (const { term, meaning } of item.terms) terms.append(node('dt', '', term), node('dd', '', meaning));
      section.append(node('h3', 'pr-kicker', 'Terms'), terms);
    }
    if (item.scene) section.append(diagram(item));
    return section;
  }

  function render(next = steps, state = status) {
    steps = next;
    status = state;
    if (panel.hidden) return;
    const item = steps.find((s) => s.kind === 'context');
    const focus = panel.contains(document.activeElement);
    if (!item) {
      shown = undefined;
      const note = missingNote(status, 'Context');
      if (panel.textContent !== note) panel.replaceChildren(node('p', 'pr-empty', note));
    } else if (shown !== item) {
      // Polling that adds an unrelated step must not restart the diagram or move the focus.
      shown = item;
      const body = node('div', 'pr-angle-body');
      body.append(article(item));
      panel.replaceChildren(body);
    } else return;
    if (focus) panel.focus({ preventScroll: true });
  }
  return { render, panel };
}
