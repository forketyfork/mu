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

export function createDiff({ pr, node, button, select, syntax }) {
  const element = node('div', 'pr-diff');
  element.setAttribute('aria-label', 'Full diff');
  const entries = [];
  let anchor = null,
    origin = null;
  let picked = [];
  function unmark() {
    for (const row of picked) row.classList.remove('pr-selection');
    picked = [];
  }
  function highlight(row) {
    row.classList.add('pr-selection');
    picked.push(row);
  }
  function mark(scope = null) {
    unmark();
    if (!anchor) return;
    const { detail, blocks } = entries[anchor.file - 1];
    if (!anchor.hunk) {
      highlight(detail.querySelector('summary'));
      return;
    }
    const hunk = scope ?? blocks[anchor.hunk - 1];
    if (!hunk) return;
    if (!anchor.side) {
      highlight(hunk);
      return;
    }
    for (const number of hunk.querySelectorAll('[data-' + anchor.side + ']')) {
      const value = Number(number.dataset[anchor.side]);
      if (value >= anchor.start && value <= anchor.end) highlight(number.parentElement);
    }
  }
  function jump(target) {
    origin = null;
    anchor = target;
    const { detail, draw } = entries[target.file - 1];
    detail.open = true;
    draw();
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
      mark(number.closest('.pr-hunk'));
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

    const stats = pr.outline[i];
    header.append(
      node('strong', '', file.path),
      node('small', '', notes.join(' · ')),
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
        block.append(title);
        for (const line of hunk.lines) block.append(codeLine(line, point));
        syntax.watch(block, file.path);
        blocks.push(block);
        detail.append(block);
      });
    }
    detail.open = !compact;
    if (detail.open) draw();
    detail.addEventListener('toggle', () => {
      if (detail.open) draw();
    });
    element.append(detail);
    entries.push({ detail, draw, blocks });
  });

  function codeLine(line, point) {
    const row = node('div', 'pr-line pr-' + line.kind);
    const sign = { add: '+', delete: '−', context: ' ' }[line.kind];
    row.append(
      lineNumber(line, point, 'old'),
      lineNumber(line, point, 'new'),
      node('span', 'pr-sign', sign),
      node('code', '', line.text),
    );
    if (line.noNewline) row.append(node('small', '', 'No newline at end of file'));
    return row;
  }
  // Limit a preview even when the citation covers a generated file or an entire hunk.
  function excerpt(target, limit = 12) {
    const block = node('div', 'pr-hunk');
    const { file, hunk, side, start, end } = target;
    const lines = pr.files[file - 1].hunks[hunk - 1].lines;
    let count = 0;
    for (const line of lines) {
      if (side && (line[side] === null || line[side] < start || line[side] > end)) continue;
      if (++count > limit) {
        block.append(node('small', 'pr-more', 'More lines in full file diff'));
        break;
      }
      block.append(codeLine(line, { file, hunk }));
    }
    syntax.watch(block, pr.files[file - 1].path);
    return block;
  }
  if (!entries.length) element.append(node('p', 'pr-empty', 'This pull request has no changed files.'));
  function clear() {
    origin = null;
    anchor = null;
    unmark();
  }
  return { element, jump, clear, excerpt };
}
