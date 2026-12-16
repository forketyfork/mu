import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { checkStep } from '../src/pull-steps.mjs';
import { DIAGRAM_LIMITS, countDiagrams, proseNodes, splitProse } from '../public/pull-prose.js';
import { fetchPull } from '../src/pull-snapshot.mjs';
import { sampleSteps, diff, metadata } from './pulls-fixture.mjs';

const { outline } = await fetchPull('example/app/21', async (_path, raw) => (raw ? diff : JSON.stringify(metadata)));
const log = await sampleSteps();
const guide = log.filter((s) => !s.claims && s.kind !== 'finish');
const record = (kind) => log.find((s) => s.kind === kind);
const claim = record('claim');
const others = guide.filter((s) => s !== claim);
const flow = 'flowchart LR\n  Editor --> Store';
const embed = (diagram, sentence = 'The editor now saves to storage.') =>
  `${sentence}\n\`\`\`mermaid\n${diagram}\n\`\`\``;

test('a text field is cut into sentences and diagrams, and a fence that never closes stays text', () => {
  assert.deepEqual(splitProse('Plain.'), [{ type: 'text', text: 'Plain.' }]);
  assert.deepEqual(splitProse(`Before.\n\`\`\`mermaid\n${flow}\n\`\`\`\nAfter.`), [
    { type: 'text', text: 'Before.' },
    { type: 'mermaid', text: flow },
    { type: 'text', text: 'After.' },
  ]);
  assert.deepEqual(splitProse('Open.\n```mermaid\nflowchart LR'), [
    { type: 'text', text: 'Open.\n```mermaid\nflowchart LR' },
  ]);
  assert.deepEqual(
    splitProse('```js\ncode\n```').map((part) => part.type),
    ['text'],
  );
  assert.equal(countDiagrams({ kind: 'check', why: embed(flow), action: embed(flow), expect: 'None.' }), 2);
  assert.equal(countDiagrams({ kind: 'overview', before: embed(flow) }), 0, 'an overview has no room for a diagram');
});

test('the view draws a paragraph for each sentence and the diagram frame for each diagram', () => {
  const made = [];
  const drawn = proseNodes(embed(flow, 'Sentence.'), {
    node: (tag, className, text) => `${tag}.${className}: ${text}`,
    diagram: (source) => {
      made.push(source);
      return 'frame';
    },
    className: 'note',
  });
  assert.deepEqual(drawn, ['p.note: Sentence.', 'frame']);
  assert.deepEqual(made, [flow]);
});

test('every explanatory field of every kind accepts a diagram, and the sentence limit ignores it', () => {
  const long = 'x'.repeat(230);
  const submit = (item, change, steps = guide.filter((s) => s !== item)) =>
    checkStep({ ...item, ...change }, steps, outline);
  submit(claim, { why: embed(flow, long) });
  submit(record('architecture'), { why: embed(flow) });
  submit(record('scenario'), { before: embed(flow), after: embed('stateDiagram-v2\n  [*] --> Saved') });
  submit(record('check'), { why: embed(flow), action: embed(flow), expect: embed(flow) });
  submit(record('context'), { background: [embed(flow, 'x'.repeat(390))] }, []);
  const route = record('route');
  const part = { why: embed(flow), anchors: [{ file: 3, hunk: 1, side: 'new', start: 1, end: 1 }] };
  submit(route, { tests: part, docs: part });
  checkStep({ v: 1, kind: 'other', id: 'rest', tests: part }, log, outline);
  const { layer, weight, basis, ...shared } = claim;
  assert.ok(layer && weight && basis);
  checkStep({ ...shared, kind: 'concern', id: 'worry', why: embed(flow) }, guide, outline);
  assert.throws(() => submit(claim, { why: embed(flow, 'x'.repeat(241)) }), /why needs 1–240/);
  assert.throws(() => submit(claim, { why: 'a'.repeat(100) + '\n' + 'b'.repeat(100) }), /one line/);
});

test('a diagram needs a sentence, and a record cannot move the text of a field onto several lines', () => {
  const submit = (why) => checkStep({ ...claim, why }, others, outline);
  assert.throws(() => submit(`\`\`\`mermaid\n${flow}\n\`\`\``), /why needs 1–240/);
  assert.throws(() => submit('Two\nlines'), /keeps each sentence on one line/);
  assert.throws(() => submit(`Open.\n\`\`\`mermaid\n${flow}`), /one line/);
  assert.throws(() => submit('Other.\n```js\ncode\n```'), /one line/);
  assert.throws(() => submit('Inline ``` fence.'), /one line/);
  assert.throws(() => submit(embed(flow, 'Hidden\u200b.')), /visible/);
});

test('titles, terms and the overview keep their single lines and take no diagram', () => {
  assert.throws(() => checkStep({ ...claim, title: embed(flow, 'Title') }, others, outline), /title/);
  const context = record('context');
  assert.throws(
    () => checkStep({ ...context, terms: [{ term: 'A', meaning: embed(flow) }] }, [], outline),
    /meaning needs/,
  );
  assert.throws(() => checkStep({ ...record('overview'), id: 'again', before: embed(flow) }, [], outline), /before/);
});

test('a diagram cannot carry markup, links, scripts or settings, and must be a known type', () => {
  const submit = (diagram) => checkStep({ ...claim, why: embed(diagram) }, others, outline);
  for (const type of [
    'flowchart TD\n  A --> B',
    'graph LR\n  A --> B',
    '%% note\nsequenceDiagram\n  A->>B: hi',
    'classDiagram\n  A <|-- B',
    'stateDiagram-v2\n  [*] --> A',
    'erDiagram\n  A ||--o{ B : has',
    'pie\n  "A" : 1',
    'classDiagram\n  class Store {\n    +data: Map\n  }\n  Store --> Cache : metadata: json',
    'flowchart LR\n  classDef changed fill:#fde,stroke:#c33\n  A:::changed --> B',
  ])
    submit(type);
  /** @type {[string, RegExp][]} */
  const refused = [
    ['%%{init: {"securityLevel": "loose"}}%%\nflowchart LR\n  A --> B', /directive/],
    ['flowchart LR\n  A["<img src=x onerror=alert(1)>"] --> B', /HTML/],
    ['flowchart LR\n  A["a<br/>b"] --> B', /HTML/],
    ['flowchart LR\n  A --> B\n  click A callback', /click/],
    ['classDiagram\n  class Foo\n  link Foo "//evil.example/phish" "Open"', /click, link or callback/],
    ['classDiagram\n  class Foo\n  callback Foo "alert"', /click, link or callback/],
    ['sequenceDiagram\n  link A: Docs @ //evil.example/x', /click, link or callback/],
    ['sequenceDiagram\n  links A: {"Docs": "//evil.example/x"}', /click, link or callback/],
    ['flowchart LR\n  A --> B %%{init: {"themeCSS": ".node rect{fill:red}"}}%%', /directive/],
    ['flowchart LR\n  A["x %%{ init: {} }%%"] --> B', /directive/],
    ['flowchart LR\n  A@{ img: "https-less.png", label: "x" }', /image/],
    ['flowchart LR\n  A@{ img : "x", label: "x" }', /image/],
    ['flowchart LR\n  A["data:image/gif;base64,AAAA"] --> B', /image/],
    ['flowchart LR\n  A --> B; click A href "x"', /click|link/],
    ['flowchart LR\n  A[a](https://example.com) --> B', /link/],
    ['flowchart LR\n  A["![x](y)"] --> B', /image/],
    ['flowchart LR\n  A --> B\n  style A fill:url(x)', /link/],
    ['flowchart LR\n  A --> B\n  ```', /fence/],
    ['flowchart LR\n  A --> B\n  ~~~', /fence/],
    ['pie\n  "javascript:alert(1)" : 1', /link/],
    ['', /starts with/],
    ['gantt\n  title x', /starts with/],
    ['c4Context\n  Person(a, "A")', /starts with/],
    ['flowchart2 LR\n  A --> B', /starts with/],
    [`flowchart LR\n  ${'A --> B\n  '.repeat(300)}`, /up to 2000/],
    ['flowchart LR\n  A --> B​', /does not see/],
  ];
  for (const [diagram, message] of refused) assert.throws(() => submit(diagram), message, diagram);
});

test('a field holds up to two diagrams and an analysis up to ten', () => {
  const three = Array(DIAGRAM_LIMITS.perField + 1)
    .fill(`\`\`\`mermaid\n${flow}\n\`\`\``)
    .join('\nBetween.\n');
  assert.throws(() => checkStep({ ...claim, why: 'Text.\n' + three }, others, outline), /up to 2 diagrams/);
  const crowded = Array.from({ length: DIAGRAM_LIMITS.perRun / 2 }, (_, i) => ({
    ...claim,
    id: 'crowd-' + i,
    why: embed(flow) + '\n' + embed(flow),
  }));
  checkStep({ ...claim, id: 'last', why: 'Plain.' }, [...others, ...crowded], outline);
  assert.throws(
    () => checkStep({ ...claim, id: 'extra', why: embed(flow) }, [...others, ...crowded], outline),
    /up to 10 diagrams/,
  );
  const revise = { v: 1, kind: 'revise', id: 'fix', step: { ...crowded[0], why: embed(flow) } };
  checkStep(revise, [...others, ...crowded], outline);
});

test('the diagram example of the analysis guide is a record that the service accepts', async () => {
  const guideText = await readFile(new URL('../skills/pr-analysis/SKILL.md', import.meta.url), 'utf8');
  const examples = [...guideText.matchAll(/```jsonl\n([\s\S]+?)\n```/g)].flatMap((match) => match[1].split('\n'));
  const diagram = examples.map((line) => JSON.parse(line)).find((step) => step.id === 'flow');
  assert.ok(diagram, 'the guide shows an architecture with a diagram');
  assert.equal(countDiagrams(diagram), 1);
  checkStep(diagram, guide, outline);
});

test('a field of unclosed fences is cut in one pass', () => {
  const lines = '```mermaid\n'.repeat(20000);
  const started = performance.now();
  const parts = splitProse('Text.\n' + lines);
  assert.deepEqual(
    parts.map((part) => part.type),
    ['text'],
  );
  assert.ok(performance.now() - started < 250, 'the cost does not grow with the square of the lines');
});
