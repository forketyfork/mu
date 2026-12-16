import { activeSteps } from '../public/pull-timeline.js';
import { parseScene } from './visual-scene.mjs';
import { ID, isObject, onlyKeys, unseen } from './visual-spec.mjs';
import { httpError as bad } from './http-error.mjs';
import { DIAGRAM_LIMITS, countDiagrams, splitProse } from '../public/pull-prose.js';
import { checkDiagram } from './pull-diagram.mjs';

function check(condition, message) {
  if (!condition) throw bad(message);
}

function shape(value, keys) {
  check(isObject(value), 'Expected an object');
  try {
    onlyKeys(value, keys, 'Record');
  } catch (error) {
    throw bad(error.message);
  }
}

function label(value, name, max = 80) {
  check(
    typeof value === 'string' && value.trim() && value.length <= max && !unseen(value),
    `${name} needs 1–${max} visible characters on one line`,
  );
}

// A field of explanation: sentences on single lines, with Mermaid diagrams between them. The limit counts the
// sentences; a diagram has its own limits. A diagram needs a sentence that says what it shows.
function prose(value, name, max = 80) {
  check(typeof value === 'string', `${name} needs text`);
  const parts = splitProse(value);
  const diagrams = parts.filter((part) => part.type === 'mermaid');
  check(diagrams.length <= DIAGRAM_LIMITS.perField, `${name} holds up to ${DIAGRAM_LIMITS.perField} diagrams`);
  for (const part of diagrams) {
    try {
      checkDiagram(part.text);
    } catch (error) {
      throw bad(`${name}: ${error.message}`);
    }
  }
  const sentences = parts.filter((part) => part.type === 'text').map((part) => part.text);
  check(
    sentences.every((text) => !text.includes('\n') && !text.includes('```')),
    `${name} keeps each sentence on one line; start a diagram with a line \`\`\`mermaid and end it with a line \`\`\``,
  );
  label(sentences.join(' '), name, max);
}

export function checkAnchor(anchor, outline) {
  shape(anchor, ['file', 'hunk', 'side', 'start', 'end']);
  const { file, hunk, side, start, end } = anchor;
  const entry = outline[file - 1];
  check(Number.isInteger(file) && entry, 'Use a file number from pr read');
  if (hunk === undefined && side === undefined && start === undefined && end === undefined) return;
  const block = entry.hunks[hunk - 1];
  check(Number.isInteger(hunk) && block, `File ${file} has ${entry.hunks.length} hunks, numbered from 1`);
  if (side === undefined && start === undefined && end === undefined) return;
  check(side === 'old' || side === 'new', 'Choose side old or new');
  const first = block[side],
    last = first + block[side + 'Count'] - 1;
  check(
    Number.isInteger(start) && Number.isInteger(end) && first <= start && start <= end && end <= last,
    last < first
      ? `Hunk ${hunk} has no ${side} lines`
      : `Use start and end within ${side} lines ${first}–${last} of hunk ${hunk}`,
  );
}

const limits = {
  context: 1,
  overview: 1,
  claim: 40,
  route: 8,
  other: 1,
  concern: 15,
  architecture: 1,
  scenario: 5,
  check: 5,
  finish: 1,
};

function checkAngle(step, steps, outline, keys) {
  const { kind, claims } = step;
  keys.push('claims');
  check(
    Array.isArray(claims) && claims.length >= 1 && claims.length <= 5 && new Set(claims).size === claims.length,
    'Give 1–5 distinct claim IDs in claims',
  );
  for (const id of claims)
    check(
      steps.some((item) => item.kind === 'claim' && item.id === id),
      'Use the id of an existing claim for each reference',
    );
  if (kind === 'scenario') {
    shape(step, [...keys, 'before', 'after', 'basis']);
    prose(step.before, 'before', 240);
    prose(step.after, 'after', 240);
    check(['fact', 'inference'].includes(step.basis), 'basis is fact or inference');
    return;
  }
  keys.push('why');
  prose(step.why, 'why', 240);
  if (kind === 'check') {
    shape(step, [...keys, 'action', 'expect', 'test']);
    prose(step.action, 'action', 240);
    prose(step.expect, 'expect', 240);
    if (step.test !== undefined) {
      checkAnchor(step.test, outline);
      check(step.test.side === 'new', 'Cite the new lines of the test');
    }
    return;
  }
  shape(step, [...keys, 'scene']);
  checkScene(step.scene, 'no architectural change');
}

// The tests or the documentation that belong to one part of the change, with the reason they matter.
function checkSupport(value, outline) {
  shape(value, ['why', 'anchors']);
  prose(value.why, 'why', 240);
  check(Array.isArray(value.anchors) && value.anchors.length >= 1 && value.anchors.length <= 50, 'Give 1–50 anchors');
  for (const anchor of value.anchors) checkAnchor(anchor, outline);
}

function checkScene(scene, absence) {
  if (scene === null) return;
  check(isObject(scene), `Give a scene object or null for ${absence}`);
  let parsed;
  try {
    parsed = parseScene(JSON.stringify(scene));
  } catch (error) {
    throw bad(error.message);
  }
  check(
    parsed.steps.some((s) => s.actions.length),
    'Give the scene at least one action',
  );
}

function checkContext(step, keys) {
  shape(step, [...keys, 'background', 'terms', 'scene']);
  const { background, terms } = step;
  check(
    Array.isArray(background) && background.length >= 1 && background.length <= 3,
    'Give 1–3 background paragraphs',
  );
  for (const paragraph of background) prose(paragraph, 'background paragraph', 400);
  check(Array.isArray(terms) && terms.length <= 8, 'Give up to 8 terms, or an empty array');
  for (const item of terms) {
    shape(item, ['term', 'meaning']);
    label(item.term, 'term', 40);
    label(item.meaning, 'meaning', 240);
  }
  check(new Set(terms.map((item) => item.term)).size === terms.length, 'Define each term once');
  checkScene(step.scene, 'no diagram');
}

export function checkStep(step, log, outline) {
  check(log.length < 150, 'An analysis holds at most 150 steps including revisions');
  check(!log.some((item) => item.id === step.id), 'Step id already taken. Use a new id.');
  const steps = activeSteps(log);
  if (step.kind === 'revise' || step.kind === 'retract') {
    check(step.v === 1 && typeof step.id === 'string' && ID.test(step.id), 'Use v: 1 and a new lowercase id');
    const revise = step.kind === 'revise';
    shape(step, ['v', 'id', 'kind', revise ? 'step' : 'target']);
    const target = revise ? step.step?.id : step.target;
    const previous = steps.find((item) => item.id === target);
    check(previous && previous.kind !== 'finish', 'Choose an existing item other than finish');
    if (revise) {
      check(step.step.kind === previous.kind, 'Keep the original kind');
      validate(
        step.step,
        steps.filter((item) => item !== previous),
        outline,
      );
    } else {
      check(
        !steps.some((item) => item.stops?.some((stop) => stop.claim === target) || item.claims?.includes(target)),
        'Revise or retract routes and other steps using this claim first',
      );
      check(
        previous.kind !== 'overview' && previous.kind !== 'context',
        'Revise the overview or the context instead of retracting it',
      );
    }
    return;
  }
  validate(step, steps, outline);
}
function validate(step, steps, outline) {
  checkRecord(step, steps, outline);
  // After the record's own checks, so that a record that they refuse costs no more than they do.
  check(
    [step, ...steps].reduce((sum, item) => sum + countDiagrams(item), 0) <= DIAGRAM_LIMITS.perRun,
    `An analysis holds up to ${DIAGRAM_LIMITS.perRun} diagrams in its text`,
  );
}
function checkRecord(step, steps, outline) {
  const { kind, id } = step;
  check(step.v === 1, 'Use v: 1');
  check(typeof id === 'string' && ID.test(id), 'Use a short lowercase id starting with a letter');
  check(typeof kind === 'string' && Object.hasOwn(limits, kind), 'Expected one of ' + Object.keys(limits).join(', '));
  check(
    steps.filter((item) => item.kind === kind).length < limits[kind],
    `At most ${limits[kind]} ${kind} records per run`,
  );
  const keys = ['v', 'id', 'kind'];
  if (kind === 'finish') {
    shape(step, keys);
    const missing = ['context', 'overview', 'claim', 'architecture', 'scenario', 'check'].filter(
      (required) => !steps.some((item) => item.kind === required),
    );
    check(!missing.length, 'Before finish, write the missing records: ' + missing.join(', ') + '. See pr guide.');
    return;
  }
  if (kind === 'other') {
    shape(step, [...keys, 'tests', 'docs']);
    check(step.tests !== undefined || step.docs !== undefined, 'Give tests, docs or both');
    for (const part of [step.tests, step.docs]) if (part !== undefined) checkSupport(part, outline);
    return;
  }
  label(step.title, 'title');
  keys.push('title');
  if (kind === 'context') {
    checkContext(step, keys);
  } else if (kind === 'architecture' || kind === 'scenario' || kind === 'check') {
    checkAngle(step, steps, outline, keys);
  } else if (kind === 'overview') {
    shape(step, [...keys, 'before', 'after']);
    label(step.before, 'before', 150);
    label(step.after, 'after', 150);
  } else if (kind === 'route') {
    shape(step, [...keys, 'stops', 'tests', 'docs']);
    for (const part of [step.tests, step.docs]) if (part !== undefined) checkSupport(part, outline);
    check(Array.isArray(step.stops) && step.stops.length >= 2 && step.stops.length <= 8, 'A route needs 2–8 stops');
    for (const stop of step.stops) {
      shape(stop, ['claim', 'verb']);
      check(
        steps.some((item) => item.kind === 'claim' && item.id === stop.claim),
        'Use the id of an existing claim for each stop',
      );
      label(stop.verb, 'verb', 36);
    }
  } else {
    keys.push('why', 'anchors', 'tests', 'risk');
    if (kind === 'claim') keys.push('layer', 'weight', 'basis');
    shape(step, keys);
    prose(step.why, 'why', 240);
    check(['low', 'medium', 'high'].includes(step.risk), 'risk is low, medium or high');
    if (kind === 'claim') {
      label(step.layer, 'layer', 32);
      check(['core', 'support', 'mechanical'].includes(step.weight), 'weight is core, support or mechanical');
      check(['fact', 'inference'].includes(step.basis), 'basis is fact or inference');
    }
    check(Array.isArray(step.anchors) && step.anchors.length >= 1 && step.anchors.length <= 50, 'Give 1–50 anchors');
    const { tests = [] } = step;
    check(
      Array.isArray(tests) && tests.length + step.anchors.length <= 50,
      'Use at most 50 anchors and tests combined',
    );
    for (const anchor of [...step.anchors, ...tests]) checkAnchor(anchor, outline);
    if (step.basis === 'fact')
      check(
        step.anchors.some((anchor) => anchor.side),
        'A fact needs a line range as evidence',
      );
  }
}

export function questionText(run, input, steps, outline) {
  const { question, target } = input;
  check(
    typeof question === 'string' && question.trim() && question.length <= 4000 && !unseen(question, true),
    'Write a question of up to 4000 characters',
  );
  let subject = 'the entire change';
  if (typeof target === 'string') {
    const step = activeSteps(steps).find((item) => item.id === target && item.kind !== 'finish');
    check(step, 'Choose an existing analysis item');
    subject = step.kind + ' ' + step.id;
  } else if (target !== null) {
    checkAnchor(target, outline);
    subject =
      'file ' +
      target.file +
      (target.hunk ? ' hunk ' + target.hunk : '') +
      (target.side ? ' ' + target.side + ' lines ' + target.start + '–' + target.end : '');
  }
  // Only validated identifiers enter the user's message. The agent reads the code as untrusted data.
  return `PR analysis ${run} · ${subject}\n\n${question.trim()}`;
}
