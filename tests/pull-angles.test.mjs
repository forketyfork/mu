import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStep, questionText } from '../src/pull-steps.mjs';
import { activeSteps } from '../public/pull-timeline.js';
import { fetchPull } from '../src/pull-snapshot.mjs';
import { sampleSteps, diff, metadata } from './pulls-fixture.mjs';

const { outline } = await fetchPull('example/app/21', async (_path, raw) => (raw ? diff : JSON.stringify(metadata)));
const log = await sampleSteps();
const guide = log.filter((s) => !s.claims && s.kind !== 'finish');
const record = (kind) => log.find((s) => s.kind === kind);

test('all angles require real claims, remain addressable and are required before finish', () => {
  for (const kind of ['architecture', 'scenario', 'check']) {
    const item = record(kind);
    assert.throws(
      () =>
        checkStep(
          record('finish'),
          log.filter((s) => s.kind !== kind && s.kind !== 'finish'),
          outline,
        ),
      new RegExp(kind),
    );
    for (const claims of [[], ['reload'], ['missing'], ['save', 'save']]) {
      assert.throws(() => checkStep({ ...item, claims }, guide, outline), /claim/);
    }
    assert.throws(
      () =>
        checkStep(
          { v: 1, kind: 'retract', id: 'drop', target: 'save' },
          [...guide.filter((s) => s.kind !== 'route'), item],
          outline,
        ),
      /using this claim/,
    );
    assert.match(
      questionText('run', { question: 'Why?', target: item.id }, log, outline),
      new RegExp(kind + ' ' + item.id),
    );
  }
  const check = record('check');
  assert.throws(() => checkStep({ ...check, test: { ...check.test, end: 2 } }, guide, outline), /within new lines/);
  assert.throws(() => checkStep({ ...check, test: { file: 1 } }, guide, outline), /new lines/);
  assert.throws(() => checkStep({ ...record('scenario'), after: 'invisible\u200b' }, guide, outline), /visible/);
});

test('architecture accepts an explicit absence and checks every scene action before publishing', () => {
  const item = record('architecture');
  const submit = (scene) => checkStep({ ...item, scene }, guide, outline);
  submit(null);
  assert.throws(() => submit(undefined), /scene object/);
  assert.throws(() => submit({ ...item.scene, html: '<script>' }), /no property/);
  assert.throws(() => submit({ ...item.scene, steps: [{ caption: 'Empty' }] }), /action/);
  assert.throws(() => submit({ ...item.scene, steps: [{ caption: 'Bad link', do: [{ send: 'missing' }] }] }), /link/);
  assert.throws(() => checkStep({ ...item, id: 'again' }, log, outline), /At most 1/);
  checkStep({ v: 1, kind: 'revise', id: 'fix', step: { ...item, scene: null } }, log, outline);
});

test('context is required before finish and keeps a reader-sized shape', () => {
  const item = record('context');
  const submit = (change) => checkStep({ ...item, ...change }, [], outline);
  assert.throws(
    () =>
      checkStep(
        record('finish'),
        log.filter((s) => s.kind !== 'context' && s.kind !== 'finish'),
        outline,
      ),
    /context/,
  );
  submit({});
  submit({ scene: null, terms: [] });
  assert.throws(() => submit({ background: [] }), /1–3 background/);
  assert.throws(() => submit({ background: Array(4).fill('Text.') }), /1–3 background/);
  assert.throws(() => submit({ background: ['x'.repeat(401)] }), /background paragraph/);
  assert.throws(() => submit({ background: ['Two\nlines'] }), /one line/);
  assert.throws(
    () => submit({ terms: Array.from({ length: 9 }, (_, i) => ({ term: 'T' + i, meaning: 'M' })) }),
    /8 terms/,
  );
  assert.throws(() => submit({ terms: [item.terms[0], item.terms[0]] }), /once/);
  assert.throws(() => submit({ terms: [{ term: 'A', meaning: 'B', extra: 1 }] }), /no property/);
  assert.throws(() => submit({ terms: [{ term: 'A', meaning: 'invisible\u200b' }] }), /visible/);
  assert.throws(() => submit({ terms: undefined }), /terms/);
  assert.throws(() => submit({ scene: undefined }), /scene object/);
  assert.throws(() => submit({ scene: { ...item.scene, steps: [{ caption: 'Empty' }] } }), /action/);
  assert.throws(() => submit({ claims: ['save'] }), /no property/);
  assert.throws(() => checkStep({ ...item, id: 'again' }, log, outline), /At most 1 context/);
});

test('the context can be revised but not retracted, and a question about it carries its address', () => {
  const item = record('context');
  checkStep({ v: 1, kind: 'revise', id: 'fix-context', step: { ...item, scene: null } }, log, outline);
  assert.throws(
    () => checkStep({ v: 1, kind: 'retract', id: 'drop-context', target: item.id }, log, outline),
    /instead of retracting/,
  );
  assert.match(questionText('run', { question: 'Why?', target: item.id }, log, outline), /context background/);
});

test('an id belongs to one record of the log, whatever its kind, so no record can displace another', () => {
  const context = record('context');
  const overview = { ...record('overview'), id: context.id };
  assert.throws(() => checkStep(overview, [context], outline), /already taken/);
  assert.equal(activeSteps([context, overview]).length, 1, 'the collision is what makes a record vanish');
  const revise = { v: 1, kind: 'revise', id: context.id, step: { ...context, scene: null } };
  assert.throws(() => checkStep(revise, [context], outline), /already taken/);
  const retract = { v: 1, kind: 'retract', id: context.id, target: 'save' };
  assert.throws(() => checkStep(retract, [context, ...guide], outline), /already taken/);
  checkStep({ ...revise, id: 'new-id' }, [context], outline);
});

test('a route explains its tests and documentation, and one record covers what fits no route', () => {
  const route = record('route');
  const part = { why: 'It reloads a saved draft.', anchors: [{ file: 3, hunk: 1, side: 'new', start: 1, end: 1 }] };
  const submit = (change) =>
    checkStep(
      { ...route, ...change },
      guide.filter((s) => s !== route),
      outline,
    );
  submit({ tests: part, docs: { ...part, anchors: [{ file: 1 }] } });
  assert.throws(() => submit({ tests: { ...part, why: '' } }), /why/);
  assert.throws(() => submit({ tests: { ...part, why: 'x'.repeat(241) } }), /why/);
  assert.throws(() => submit({ tests: { ...part, anchors: [] } }), /1–50 anchors/);
  assert.throws(() => submit({ tests: { ...part, anchors: [{ file: 9 }] } }), /file number/);
  assert.throws(
    () => submit({ tests: { ...part, anchors: [{ file: 3, hunk: 1, side: 'old', start: 1, end: 1 }] } }),
    /old lines/,
  );
  assert.throws(() => submit({ tests: { ...part, extra: 1 } }), /no property/);
  assert.throws(() => submit({ tests: [part.anchors[0]] }), /Expected an object/);
  const other = { v: 1, kind: 'other', id: 'rest', tests: part };
  const reviewable = log.filter((s) => s.kind !== 'finish');
  checkStep(other, reviewable, outline);
  checkStep({ ...other, tests: undefined, docs: part }, reviewable, outline);
  assert.throws(() => checkStep({ v: 1, kind: 'other', id: 'rest' }, reviewable, outline), /tests, docs or both/);
  assert.throws(() => checkStep({ ...other, title: 'Rest' }, reviewable, outline), /no property/);
  assert.throws(() => checkStep({ ...other, id: 'rest-two' }, [...reviewable, other], outline), /At most 1 other/);
  checkStep({ v: 1, kind: 'revise', id: 'fix-route', step: { ...route, tests: part } }, log, outline);
});
