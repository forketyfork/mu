import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStep, questionText } from '../src/pull-steps.mjs';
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
