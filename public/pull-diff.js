import { fileNotes } from './visual/patch.js';

export function anchorLabel(pr, anchor) {
  const path = pr.files[anchor.file - 1].path;
  if (!anchor.side) return path + (anchor.hunk ? ' · hunk ' + anchor.hunk : '');
  return path + ' · ' + anchor.side + ' ' + anchor.start + (anchor.start === anchor.end ? '' : '–' + anchor.end);
}

export function overlaps(a, b) {
  if (a.file !== b.file) return false;
  if (!a.hunk || !b.hunk) return true;
  if (a.hunk !== b.hunk) return false;
  if (!a.side || !b.side) return true;
  return a.side === b.side && a.start <= b.end && b.start <= a.end;
}

export function createDiff({ pr, node, button, select }) {
  const element = node('div', 'pr-diff');
  element.setAttribute('aria-label', 'Full diff');
  const entries = [];
  let anchor = null,
    origin = null;
  const markers = [];
  let citations = new Map();
  function paint() {
    for (const { keys, marker } of markers) {
      const item = keys.map((key) => citations.get(key)).find(Boolean);
      marker.textContent = item?.badge ?? '';
      marker.title = item?.title ?? '';
      marker.classList.toggle('pr-cited', Boolean(item));
    }
  }
  function mark() {
    for (const row of element.querySelectorAll('.pr-selection')) row.classList.remove('pr-selection');
    if (!anchor) return;
    const { detail, blocks } = entries[anchor.file - 1];
    if (!anchor.hunk) {
      detail.querySelector('summary').classList.add('pr-selection');
      return;
    }
    const hunk = blocks[anchor.hunk - 1];
    if (!hunk) return;
    if (!anchor.side) {
      hunk.classList.add('pr-selection');
      return;
    }
    for (const number of hunk.querySelectorAll('[data-' + anchor.side + ']')) {
      const value = Number(number.dataset[anchor.side]);
      if (value >= anchor.start && value <= anchor.end) number.parentElement.classList.add('pr-selection');
    }
  }
  function jump(target) {
    origin = null;
    anchor = target;
    const { detail, draw } = entries[target.file - 1];
    detail.open = true;
    draw();
    paint();
    mark();
    element.querySelector('.pr-selection')?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  function lineNumber(line, base, side) {
    const value = line[side];
    if (value === null) return node('span', 'pr-number');
    const number = button(String(value), 'pr-number', (event) => {
      const point = { ...base, side, start: value, end: value };
      if (
        event.shiftKey &&
        origin &&
        origin.file === point.file &&
        origin.hunk === point.hunk &&
        origin.side === side
      ) {
        point.start = Math.min(origin.start, value);
        point.end = Math.max(origin.start, value);
      } else origin = point;
      anchor = point;
      mark();
      select(point);
    });
    number.dataset[side] = value;
    number.title = 'Select ' + side + ' line ' + value + ' · Shift-click to extend';
    number.setAttribute('aria-label', number.title);
    return number;
  }
  const compact = pr.additions + pr.deletions > 6000 || pr.files.length > 120;
  pr.files.forEach((file, i) => {
    const detail = node('details', 'pr-file');
    const header = node('summary', 'pr-file-head');
    const notes = fileNotes(file);
    const pin = node('span', 'pr-pin');
    const stats = pr.outline[i];
    header.append(
      node('strong', '', file.path),
      node('small', '', notes.join(' · ')),
      pin,
      node('span', 'pr-plus', '+' + stats.plus),
      node('span', 'pr-minus', '−' + stats.minus),
    );
    detail.append(header);
    const blocks = [];
    function draw() {
      if (blocks.length) return;
      file.hunks.forEach((hunk, j) => {
        const point = { file: i + 1, hunk: j + 1 };
        const block = node('section', 'pr-hunk');
        const title = button(
          `@@ −${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ ${hunk.heading}`,
          'pr-hunk-title',
          () => {
            anchor = point;
            origin = null;
            mark();
            select(point);
          },
        );
        const marker = node('span', 'pr-marker');
        markers.push({ keys: [point.file + '-' + point.hunk], marker });
        title.prepend(marker);
        block.append(title);
        for (const line of hunk.lines) {
          const row = node('div', 'pr-line pr-' + line.kind);
          const sign = { add: '+', delete: '−', context: ' ' }[line.kind];
          const dot = node('span', 'pr-marker');
          markers.push({
            keys: ['old', 'new']
              .filter((side) => line[side] !== null)
              .map((side) => point.file + '-' + point.hunk + '-' + side + '-' + line[side]),
            marker: dot,
          });
          row.append(
            dot,
            lineNumber(line, point, 'old'),
            lineNumber(line, point, 'new'),
            node('span', 'pr-sign', sign),
            node('code', '', line.text),
          );
          if (line.noNewline) row.append(node('small', '', 'No newline at end of file'));
          block.append(row);
        }
        blocks.push(block);
        detail.append(block);
      });
    }
    detail.open = !compact;
    if (detail.open) draw();
    detail.addEventListener('toggle', () => {
      if (detail.open && !blocks.length) {
        draw();
        paint();
      }
    });
    element.append(detail);
    entries.push({ detail, blocks, draw, pin });
  });
  if (!entries.length) element.append(node('p', 'pr-empty', 'This pull request has no changed files.'));
  function update(steps, read, route) {
    const pins = steps.filter((s) => s.anchors);
    citations = new Map();
    for (const item of pins) {
      const index = route?.stops.findIndex((stop) => stop.claim === item.id) ?? -1;
      const badge = index >= 0 ? String(index + 1) : item.kind === 'concern' ? '!' : '◆';
      for (const a of item.anchors) {
        if (!a.hunk) continue;
        const key = a.file + '-' + a.hunk + (a.side ? '-' + a.side + '-' + a.start : '');
        if (index >= 0 || !citations.has(key)) citations.set(key, { badge, title: item.title });
      }
    }
    paint();
    entries.forEach(({ detail, pin }, i) => {
      const linked = pins.filter((s) => s.anchors.some((a) => a.file === i + 1));
      pin.textContent = linked.length ? '◆ ' + linked.length : read.includes(i + 1) ? 'Read' : '';
      pin.title = linked.map((s) => s.title).join('\n');
      detail.classList.toggle('pr-read', read.includes(i + 1));
      detail.classList.toggle('pr-linked', linked.length > 0);
    });
  }
  function clear() {
    anchor = null;
    origin = null;
    mark();
  }
  return { element, jump, update, clear };
}
