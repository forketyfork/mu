import { activeSteps } from './pull-timeline.js';
import { anchorLabel, overlaps } from './pull-diff.js';
import { proseNodes } from './pull-prose.js';

// A saved run may contain overlapping routes. Give each explanation one home, even
// when several scenarios share it. Keep overflow accessible outside the outline.
export function readingOrder(steps) {
  const claims = steps.filter((s) => s.kind === 'claim');
  const left = new Map(claims.map((s) => [s.id, s]));
  const topics = [];
  const extraRoutes = [];
  function topic(title, ids, route = null) {
    if (topics.length === 3) return false;
    const items = [];
    for (const id of ids) {
      if (!left.has(id)) continue;
      items.push(left.get(id));
      left.delete(id);
      if (items.length === 5) break;
    }
    if (!items.length) return false;
    topics.push({ title, items, route });
    return true;
  }
  for (const route of steps.filter((s) => s.kind === 'route')) {
    const ids = route.stops.map((stop) => stop.claim);
    if (!topic(route.title, ids, route)) extraRoutes.push(route);
  }
  if (left.size) topic(topics.length ? 'More changes' : 'Changes', left.keys());
  const concerns = steps.filter((s) => s.kind === 'concern');
  const checks = [...claims, ...concerns].filter(
    (s) => s.kind === 'concern' || s.basis === 'inference' || s.risk === 'high',
  );
  const score = (s) => ({ low: 0, medium: 1, high: 2 })[s.risk] * 2 + Number(s.kind === 'concern');
  checks.sort((a, b) => score(b) - score(a));
  return { topics, extraRoutes, extra: [...left.values(), ...concerns], checks: checks.slice(0, 3) };
}

// Classify saved runs as well as new ones. An explicit test citation can
// identify test code in an otherwise ordinary source file.
export function evidenceKind(path) {
  if (
    /(?:^|\/)(?:__tests__|tests?|specs?|testdata|testfixtures|(?:common|jvm|ios|js|android|integration)Test)\/|(?:^|\/)test_[^/]+$|[._-](?:tests?|spec)\.[^/]+$/i.test(
      path,
    ) ||
    /(?:Test|Spec)s?\.[^./]+$/.test(path)
  )
    return 'tests';
  if (
    /(?:^|\/)(?:docs?|documentation)\/|\.(?:md|mdx|markdown|rst|adoc|asciidoc)$|(?:^|\/)(?:readme|changelog|contributing)(?:\.[^/]*)?$/i.test(
      path,
    )
  )
    return 'docs';
  return 'code';
}

function evidence(item, pr) {
  const groups = { code: [], tests: [], docs: [] };
  for (const a of item.anchors) groups[evidenceKind(pr.files[a.file - 1].path)].push(a);
  for (const a of item.tests ?? []) {
    const kind = evidenceKind(pr.files[a.file - 1].path);
    (kind === 'docs' ? groups.docs : groups.tests).push(a);
  }
  return groups;
}

// A route or the other record can explain the tests and documentation of its part of the change.
function supportAnchors(step) {
  return [...(step.tests?.anchors ?? []), ...(step.docs?.anchors ?? [])];
}

// A claim lists its test ranges in an array. A route lists them in an object with an explanation.
function citedTests(step) {
  return Array.isArray(step.tests) ? step.tests : [];
}

// The range that covers two overlapping anchors, so that no cited line drops out of the fold.
function cover(a, b) {
  if (!a.hunk || !b.hunk) return { file: a.file };
  if (!a.side || !b.side) return { file: a.file, hunk: a.hunk };
  return { file: a.file, hunk: a.hunk, side: a.side, start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
}

// Test and documentation ranges of one part of the change, each line shown once, with the explanations the
// worker gave. A note is a route or the other record; a route outside the topics names itself.
function supportFor(items, notes, pr) {
  const groups = { tests: { notes: [], items: [] }, docs: { notes: [], items: [] } };
  function add(kind, anchor) {
    const list = groups[kind].items;
    let merged = anchor;
    for (let i = list.length - 1; i >= 0; i--) {
      if (!overlaps(list[i], merged)) continue;
      merged = cover(list[i], merged);
      list.splice(i, 1);
    }
    list.push(merged);
  }
  for (const note of notes) {
    for (const kind of ['tests', 'docs']) {
      if (!note[kind]) continue;
      groups[kind].notes.push({ title: note.named ? note.title : '', why: note[kind].why });
      for (const a of note[kind].anchors) add(kind, a);
    }
  }
  for (const item of items) {
    const { tests, docs } = evidence(item, pr);
    for (const a of tests) add('tests', a);
    for (const a of docs) add('docs', a);
  }
  return groups;
}

function remainingEvidence(steps, outline) {
  const cited = new Map();
  for (const step of steps) {
    for (const a of [...(step.anchors ?? []), ...citedTests(step), ...supportAnchors(step)]) {
      if (!cited.has(a.file)) cited.set(a.file, new Set());
      cited.get(a.file).add(a.hunk);
    }
  }
  const groups = { code: [], tests: [], docs: [] };
  for (const { file, path, hunks } of outline) {
    const kind = evidenceKind(path);
    const seen = cited.get(file);
    if (kind === 'code' || !hunks.length) {
      if (!seen) groups[kind].push({ file });
    } else {
      hunks.forEach((_, i) => {
        if (!seen?.has(i + 1)) groups[kind].push({ file, hunk: i + 1 });
      });
    }
  }
  return groups;
}

export function createGuide({ guide, pr, node, button, flow, ask, jump, diff, status, current: run, mermaid }) {
  const prose = (text, options) =>
    proseNodes(text, { node, diagram: (source) => mermaid(source, 'Diagram'), ...options });
  const win = guide.ownerDocument.defaultView;
  const motion = win.matchMedia('(prefers-reduced-motion: reduce)');
  const log = [];
  const outline = node('nav', 'pr-outline');
  outline.setAttribute('aria-label', 'Guide topics');
  const intro = node('div', 'pr-intro');
  const body = node('div', 'pr-reading');
  const column = node('div', 'pr-column');
  column.append(outline, body);
  const waiting = node('section', 'pr-wait sweeping');
  const title = node('h2', '', 'Preparing your guide');
  const ready = node(
    'div',
    'pr-ready',
    'Diff ready · ' + pr.files.length + (pr.files.length === 1 ? ' file' : ' files'),
  );
  const progress = node('strong', 'pr-phase');
  progress.setAttribute('role', 'status');
  const latest = node('code', 'pr-latest');
  const note = node('p', '', 'The first explanation will appear here. You can browse the full diff while you wait.');
  waiting.append(title, ready, progress, latest, note);
  guide.append(intro, column);
  function showProgress(read) {
    const phase = read.length
      ? read.length + ' of ' + pr.files.length + (pr.files.length === 1 ? ' file read' : ' files read')
      : 'Waiting for the agent to read the first file';
    if (waiting.parentNode && progress.textContent === phase) return;
    progress.textContent = phase;
    if (read.length) latest.textContent = 'Latest read · ' + pr.files[read.at(-1) - 1].path;
    if (!waiting.parentNode) guide.prepend(waiting);
    column.hidden = true;
  }
  function interrupt() {
    if (!waiting.parentNode) return;
    waiting.remove();
    status.textContent = '';
    column.hidden = false;
  }
  if (run.status === 'working') showProgress([]);
  const cards = new Map();
  let steps = [];
  let links = [];
  let current;
  let chosen;
  let chosenAt;

  function track() {
    if (guide.hidden || !links.length) return;
    const edge = guide.getBoundingClientRect().top + 32;
    // A late step may never reach the top of a short guide. Keep its explicit
    // selection until the reader scrolls away.
    if (guide.scrollTop !== chosenAt) chosen = null;
    const entry =
      links.find(({ card }) => card === chosen) ??
      links.findLast(({ card }) => card.getBoundingClientRect().top <= edge) ??
      links[0];
    if (entry === current) return;
    current?.link.removeAttribute('aria-current');
    entry.link.setAttribute('aria-current', 'location');
    current = entry;
  }
  guide.addEventListener('scroll', track);
  function reveal(card) {
    const details = card.closest('details');
    if (details) details.open = true;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'start' });
    chosen = details ?? card;
    chosenAt = guide.scrollTop;
    track();
  }
  function preview(a) {
    const frame = node('div', 'pr-preview');
    frame.append(
      flow(
        node('strong', '', anchorLabel(pr, a)),
        button('Full file diff →', 'pr-action pr-full', () => jump(a)),
      ),
    );
    if (a.hunk) frame.append(diff.excerpt(a));
    return frame;
  }
  function disclosure(title, style, count, hint = '') {
    const details = node('details', style);
    const summary = node('summary', '');
    summary.append(node('strong', '', title), node('span', 'pr-count', String(count)), node('small', '', hint));
    details.append(summary);
    return details;
  }
  // Open folds survive the rebuild that every new step causes.
  const opened = new Set();
  function fold(title, style, items, { notes = [], key }) {
    const name = pr.files[items[0].file - 1].path.split('/').at(-1);
    const details = disclosure(title, style, items.length, name);
    let filled = false;
    function fill() {
      if (filled || !details.open) return;
      filled = true;
      for (const { title: route, why } of notes) {
        const note = node('div', 'pr-note');
        note.append(...prose(why));
        if (route) note.querySelector('p')?.prepend(node('strong', '', route + ' · '));
        details.append(note);
      }
      for (const a of items) details.append(preview(a));
    }
    details.addEventListener('toggle', () => {
      if (details.open) opened.add(key);
      else opened.delete(key);
      fill();
    });
    if (opened.has(key)) {
      details.open = true;
      fill();
    }
    return details;
  }
  // The tests and documentation of one part of the change sit with that part, never in sections of their own.
  function supporting(parent, groups, scope) {
    for (const [kind, title] of [
      ['tests', 'Tests'],
      ['docs', 'Documentation'],
    ]) {
      const { items, notes } = groups[kind];
      if (items.length) parent.append(fold(title, 'pr-' + kind, items, { notes, key: scope + '|' + kind }));
    }
  }
  function build(item) {
    const section = node('section', 'pr-step');
    section.tabIndex = -1;
    section.dataset.step = item.id;
    const label = item.kind === 'concern' ? 'Finding' : item.basis === 'inference' ? 'Inference' : '';
    const tags = [label, item.risk === 'high' ? 'High risk' : ''].filter(Boolean).join(' · ');
    if (tags) section.append(node('small', 'pr-warning', tags));
    section.append(
      flow(
        node('h3', '', item.title),
        button('Ask about this', 'pr-btn pr-ask-step', () => ask(item)),
      ),
      ...prose(item.why),
    );
    const groups = evidence(item, pr);
    const [first, ...rest] = groups.code;
    if (first) section.append(preview(first));
    if (rest.length) section.append(fold('Additional evidence', 'pr-evidence', rest, { key: item.id + '|more' }));
    return section;
  }
  function receive(data) {
    const preparing = !log.length && !data.steps.length && data.status === 'working' && !data.error;
    if (preparing) {
      showProgress(data.read);
      if (status.textContent !== progress.textContent) status.textContent = progress.textContent;
      return;
    }
    const firstStep = Boolean(waiting.parentNode);
    interrupt();
    const message =
      data.error ??
      (data.status === 'working'
        ? 'Reading · ' + data.read.length + ' of ' + pr.files.length + ' files'
        : data.status === 'complete'
          ? ''
          : data.status === 'incomplete'
            ? 'Analysis incomplete. Ask to continue or analyze again.'
            : data.status === 'paused'
              ? 'Analysis paused. Continue it from its card in the workspace.'
              : data.status);
    if (status.textContent !== message) status.textContent = message;
    if (!data.steps.length) return;
    const live = !firstStep && (log.length > 0 || data.status === 'working');
    log.push(...data.steps);
    steps = activeSteps(log);
    const { topics, extra, extraRoutes, checks } = readingOrder(steps);
    const overview = steps.find((s) => s.kind === 'overview');
    const top = guide.getBoundingClientRect().top;
    const pinned =
      !guide.hidden && guide.scrollTop > 0 && links.find(({ card }) => card.getBoundingClientRect().bottom > top)?.card;
    const offset = pinned && pinned.getBoundingClientRect().top;
    const oldScroll = guide.scrollTop;
    const outlineScroll = outline.scrollTop;
    const focus = guide.ownerDocument.activeElement;
    const hadFocus = guide.contains(focus);
    const expanded = new Set(Array.from(body.querySelectorAll(':scope > details[open]'), (d) => d.className));
    intro.replaceChildren();
    outline.replaceChildren();
    body.replaceChildren();
    links = [];
    for (const id of cards.keys()) if (!steps.some((s) => s.id === id)) cards.delete(id);
    let delay = 0;
    function add(item, parent) {
      const old = cards.get(item.id);
      const card = old?.item === item ? old.card : build(item);
      cards.set(item.id, { item, card });
      parent.append(card);
      if (live && card !== old?.card && !motion.matches && !guide.hidden) {
        card.animate(
          [
            { opacity: 0, transform: 'translateY(8px)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 320, delay: Math.min(delay, 800), fill: 'backwards', easing: 'ease-out' },
        );
        delay += 120;
      }
      return card;
    }
    if (overview) {
      intro.append(
        flow(
          node('h2', '', overview.title),
          button('Ask about summary', 'pr-action', () => ask(overview)),
        ),
        node('p', '', overview.before + ' ' + overview.after),
      );
    }
    for (const item of checks) {
      const review = flow(
        node('strong', '', 'Worth checking'),
        node('span', '', item.title),
        button('See evidence →', 'pr-action', () => reveal(cards.get(item.id).card)),
      );
      review.classList.add('pr-check');
      intro.append(review);
    }
    function entry(title, card) {
      const link = button(title, 'pr-jump', () => reveal(card));
      links.push({ link, card });
      outline.append(link);
    }
    for (const { title, items, route } of topics) {
      outline.append(node('strong', 'pr-kicker', title));
      if (route) outline.append(button('Ask about topic', 'pr-action', () => ask(route)));
      const part = node('section', 'pr-topic');
      part.append(node('h2', 'pr-topic-title', title));
      body.append(part);
      for (const item of items) entry(item.title, add(item, part));
      supporting(part, supportFor(items, route ? [route] : [], pr), title);
    }
    const remaining = remainingEvidence(steps, pr.outline);
    const rest = steps.find((s) => s.kind === 'other');
    const other = supportFor(
      extra,
      [...(rest ? [rest] : []), ...extraRoutes.map((route) => ({ ...route, named: true }))],
      pr,
    );
    other.tests.items.push(...remaining.tests);
    other.docs.items.push(...remaining.docs);
    const count =
      extra.length + extraRoutes.length + remaining.code.length + other.tests.items.length + other.docs.items.length;
    if (count) {
      const more = disclosure('Also changed', 'pr-extra', count);
      for (const item of extra) add(item, more);
      for (const route of extraRoutes) more.append(button('Ask about ' + route.title, 'pr-action', () => ask(route)));
      for (const a of remaining.code) more.append(button(anchorLabel(pr, a) + ' →', 'pr-action', () => jump(a)));
      supporting(more, other, 'Also changed');
      body.append(more);
    }
    for (const group of body.querySelectorAll(':scope > details')) {
      group.open = expanded.has(group.className);
      entry(group.querySelector('strong').textContent, group);
    }
    if (firstStep && !motion.matches && !guide.hidden) {
      guide.animate(
        [
          { opacity: 0.45, transform: 'translateY(4px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 260, easing: 'ease-out' },
      );
    }
    if (pinned) {
      const replacement = pinned.dataset.step
        ? cards.get(pinned.dataset.step)?.card
        : body.querySelector(':scope > .' + pinned.className);
      if (replacement && replacement.getClientRects().length)
        guide.scrollTop += replacement.getBoundingClientRect().top - offset;
      else guide.scrollTop = oldScroll;
    }
    outline.scrollTop = outlineScroll;
    if (hadFocus)
      (focus.isConnected ? focus : (outline.querySelector('button') ?? guide)).focus({ preventScroll: true });
    track();
  }
  return {
    get steps() {
      return steps;
    },
    receive,
    interrupt,
    track,
    related: (anchor) =>
      steps.filter((s) => s.anchors && [...s.anchors, ...(s.tests ?? [])].some((a) => overlaps(a, anchor))),
    reveal: (id) => reveal(cards.get(id).card),
  };
}
