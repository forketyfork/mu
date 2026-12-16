import { anchorLabel } from './pull-diff.js';
import { FRAME_PAGE, themeTokens } from './visuals-view.js';

export function createAngles({ pr, node, button, flow, ask, jump, reveal, addTab, document }) {
  let frame;
  let steps = [];
  let status = 'loading';
  const views = [];
  for (const [kind, name] of [
    ['architecture', 'Architecture'],
    ['scenario', 'Scenarios'],
    ['check', 'Checks'],
  ]) {
    const panel = node('div', 'pr-angle pr-angle-' + kind);
    panel.tabIndex = -1;
    addTab(name, kind, panel);
    views.push({ kind, name, panel, shown: [] });
  }

  function theme() {
    frame?.contentWindow?.postMessage({ type: 'theme', tokens: themeTokens(document.documentElement) }, '*');
  }
  document.addEventListener('mu-theme-change', theme);
  function dispose() {
    document.removeEventListener('mu-theme-change', theme);
    frame?.remove();
  }

  function diagram(item) {
    const player = node('iframe', 'pr-scene');
    player.title = item.title;
    player.setAttribute('sandbox', 'allow-scripts');
    player.src = FRAME_PAGE;
    player.addEventListener(
      'load',
      () => {
        // A single line of JSON inside a fixed fence keeps every label inside the scene.
        const body = '~~~scene\n' + JSON.stringify(item.scene) + '\n~~~';
        player.contentWindow.postMessage(
          {
            type: 'render',
            fitScene: true,
            tokens: themeTokens(document.documentElement),
            sections: [{ id: item.id, rev: 1, body }],
          },
          '*',
        );
      },
      { once: true },
    );
    frame = player;
    return player;
  }

  function pair(left, leftText, right, rightText) {
    const row = node('div', 'pr-pair');
    for (const [label, value] of [
      [left, leftText],
      [right, rightText],
    ]) {
      const cell = node('div');
      cell.append(node('strong', 'pr-kicker', label), node('p', '', value));
      row.append(cell);
    }
    return row;
  }

  function article(item, claims) {
    const section = node('section', 'pr-angle-item');
    const title = item.scene === null ? 'No architectural change' : item.title;
    section.append(
      flow(
        node('h2', '', title),
        button('Ask about this', 'pr-action', () => ask(item)),
      ),
    );
    if (item.kind === 'scenario') {
      if (item.basis === 'inference') section.append(node('small', 'pr-warning', 'Inference'));
      section.append(pair('Before', item.before, 'After', item.after));
    } else {
      section.append(node('p', '', item.why));
      if (item.kind === 'check') {
        section.append(pair('Try', item.action, 'Expect', item.expect));
        section.append(
          item.test
            ? button('Test in diff · ' + anchorLabel(pr, item.test) + ' →', 'pr-action pr-test-link', () =>
                jump(item.test),
              )
            : node('small', '', 'No test cited for this check'),
        );
      }
    }
    const links = flow(node('small', '', 'In the guide'));
    for (const claim of claims) links.append(button(claim.title + ' →', 'pr-action', () => reveal(claim.id)));
    section.append(links);
    if (item.scene) section.append(diagram(item));
    return section;
  }

  function render(next = steps, state = status) {
    steps = next;
    status = state;
    const view = views.find((v) => !v.panel.hidden);
    if (!view) return;
    const { kind, name, panel } = view;
    const items = steps.filter((s) => s.kind === kind);
    if (!items.length) {
      if (kind === 'architecture') frame = null;
      const focus = panel.contains(document.activeElement);
      view.shown = [];
      const note =
        status === 'loading'
          ? 'Loading analysis…'
          : status === 'working'
            ? 'Waiting for the agent to add this view…'
            : 'This analysis does not include the ' + name + ' view. Ask the agent to add it or choose Analyze again.';
      if (panel.textContent !== note) panel.replaceChildren(node('p', 'pr-empty', note));
      if (focus) panel.focus({ preventScroll: true });
      return;
    }
    const groups = items.map((item) => item.claims.map((id) => steps.find((s) => s.id === id)));
    // Keep playback and focus intact when polling adds an unrelated step.
    const shown = [...items, ...groups.flat()];
    if (view.shown.length === shown.length && shown.every((s, i) => view.shown[i] === s)) return;
    view.shown = shown;
    if (kind === 'architecture') frame = null;
    const focus = panel.contains(document.activeElement);
    const body = node('div', 'pr-angle-body');
    if (kind === 'check')
      body.append(
        node('p', 'pr-angle-note', 'Suggested checks. A cited test shows what the diff asserts. Mu has not run it.'),
      );
    items.forEach((item, i) => body.append(article(item, groups[i])));
    panel.replaceChildren(body);
    if (focus) panel.focus({ preventScroll: true });
  }
  return { render, dispose };
}
