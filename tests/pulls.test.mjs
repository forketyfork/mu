import test from 'node:test';
import assert from 'node:assert/strict';
import { pullKey, pullFromHash } from '../public/pull-link.js';
import { activeSteps } from '../public/pull-timeline.js';
import { archivedItems } from '../public/model.js';
import { fetchPull } from '../src/pull-snapshot.mjs';
import { checkStep } from '../src/pull-steps.mjs';
import { parseModels } from '../src/pull-models.mjs';
import { until } from './wait.mjs';
import { diff, metadata, pullFixture, url, sampleSteps, guideSteps, fakeAnalysis } from './pulls-fixture.mjs';

test('only a GitHub pull link supplies a repository and number', () => {
  assert.equal(pullKey(url.toUpperCase() + '/files?x=y#diff-abc'), 'example/app/21');
  assert.equal(pullFromHash('#pulls/example/app/21'), 'example/app/21');
  for (const value of [
    'https://github.com.evil.test/owner/repo/pull/1',
    'https://github.com/o/../pull/3',
    'https://github.com/@other/r/pull/1',
    'https://github.com/o/%2f/pull/1',
    url + 'a',
    url.replace('pull', 'issues'),
    'javascript:' + url,
  ])
    assert.equal(pullKey(value), null);
});

test('imports deduplicate, keep previous revisions and refuse incomplete or changing diffs', async (t) => {
  const { open, user, calls, source, agent, app } = await pullFixture(t, { installed: () => false });
  const pr = await open();
  assert.deepEqual(pr.adapters, []);
  assert.equal(pr.files[0].hunks[0].lines[1].old, 2);
  assert.match(pr.files[0].hunks[0].lines.at(-1).text, /⟦U\+202E⟧/);
  assert.equal((await open({ url: url + '/files' })).snapshot, pr.snapshot);
  assert.deepEqual(calls, Array(3).fill('repos/example/app/pulls/21'));
  assert.equal((await user('/api/pulls/analyze', { snapshot: pr.snapshot, adapter: 'codex' })).status, 400);
  source.metadata.additions++;
  assert.equal((await user('/api/pulls/open', { url, refresh: true })).status, 502);
  source.metadata.additions--;
  source.metadata.head.sha = 'c'.repeat(40);
  const changed = await open({ refresh: true });
  assert.notEqual(changed.snapshot, pr.snapshot);
  assert.equal((await open({ snapshot: pr.snapshot })).head, pr.head);
  assert.equal((await user('/api/pulls')).body[0].snapshot, changed.snapshot);
  app.store.createAgent({ id: 'other', role: 'worker', adapter: 'manual' });
  const other = agent('other');
  for (const [path, input] of [
    ['/api/pulls', undefined],
    ['/api/pulls/models?adapter=codex', undefined],
    ['/api/pulls/open', { url }],
    ['/api/pulls/analyze', { snapshot: pr.snapshot, adapter: 'codex' }],
  ])
    assert.equal((await other(path, input)).status, 403);
  let read = 0;
  await assert.rejects(
    fetchPull('example/app/21', async (_path, raw) =>
      raw ? diff : JSON.stringify(read++ ? source.metadata : metadata),
    ),
    /changed during import/,
  );
});

test('CLI catalogs use visible Codex slugs and qualified pi names', () => {
  assert.deepEqual(
    parseModels(
      'codex',
      JSON.stringify({
        models: [
          { slug: 'hidden', visibility: 'hide' },
          { slug: 'visible', visibility: 'list' },
        ],
      }),
    ),
    ['visible'],
  );
  assert.deepEqual(
    parseModels(
      'pi',
      'provider  model   context  max-out  thinking  images\nlocal    test-id  128K     16K      yes       no\n',
    ),
    ['local/test-id'],
  );
  assert.deepEqual(parseModels('pi', 'No models available. Use /login to log in.'), []);
  assert.throws(() => parseModels('pi', 'unexpected output'), /table/);
});

test('Claude Code alone can launch a private analysis worker', async (t) => {
  const { open, user, app } = await pullFixture(t, { installed: (name) => name === 'claude', run: fakeAnalysis });
  const { snapshot, adapters } = await open();
  assert.deepEqual(adapters, ['claude']);
  assert.equal((await user('/api/pulls/models?adapter=codex')).status, 400);
  const { status, body } = await user('/api/pulls/analyze', { snapshot, adapter: 'claude' });
  assert.equal(status, 201);
  await until(() => app.store.agent(body.id).status === 'idle' && !app.store.agent(body.id).pending, 'Claude analysis');
  assert.equal(app.store.agent(body.id).analysis, true);
  assert.equal((await user('/api/pulls/runs/' + body.id)).body.complete, true);
});

test('analysis model choices are scoped to installed harnesses and report catalog failures', async (t) => {
  const probes = [];
  const { user, app } = await pullFixture(t, {
    cliArgs: { claude: ['--model', 'configured-alias'], codex: ['-m', 'configured'], pi: ['--model=local/test'] },
    pullModels: async (adapter) => {
      probes.push(adapter);
      if (adapter === 'pi') throw new Error('private CLI output');
      return ['configured', 'available', 'invalid name'];
    },
  });
  app.store.createAgent({ id: 'prior', role: 'worker', adapter: 'codex', model: 'previous' });
  app.store.updateAgent('prior', {
    usage: { a: { adapter: 'codex', model: 'reported' }, b: { adapter: 'pi', model: 'short' } },
  });
  const choices = (adapter) => user('/api/pulls/models?adapter=' + adapter);
  assert.equal((await choices('manual')).status, 400);
  assert.deepEqual((await choices('claude')).body.models, ['configured-alias']);
  assert.deepEqual((await choices('codex')).body.models, ['configured', 'previous', 'reported', 'available']);
  const pi = (await choices('pi')).body;
  assert.deepEqual(pi.models, ['local/test']);
  assert.match(pi.warning, /pi --list-models/);
  assert.doesNotMatch(pi.warning, /private CLI output/);
  assert.deepEqual(probes, ['codex', 'pi']);
});

test('the shipped guide runs through the CLI, updates the guide and keeps Q&A in its own session', async (t) => {
  const { app, user, open, turns } = await pullFixture(t, { run: fakeAnalysis });
  const { snapshot } = await open();
  for (const adapter of ['manual', 'demo', 'pi'])
    assert.equal((await user('/api/pulls/analyze', { snapshot, adapter })).status, 400);
  const launch = await user('/api/pulls/analyze', { snapshot, adapter: 'codex', model: 'test-model' });
  assert.equal(launch.status, 201, JSON.stringify(launch.body));
  const { id } = launch.body;
  const path = '/api/pulls/runs/' + id;
  const wait = () =>
    until(
      () => !app.runner.running(id) && (!app.store.agent(id).pending || app.store.agent(id).status === 'error'),
      'analysis turn',
    );
  await wait();
  const result = (await user(path)).body;
  assert.equal(result.status, 'complete', result.error);
  assert.deepEqual(result.steps, await sampleSteps());
  assert.deepEqual(result.read, [1, 2, 3]);
  assert.deepEqual((await user(path + '?after=' + (result.steps.length - 1))).body.steps, [result.steps.at(-1)]);
  app.store.updateAgent(id, { paused: { at: new Date().toISOString(), by: 'user' } });
  assert.equal((await user(path)).body.status, 'paused');
  app.store.updateAgent(id, { paused: null });
  assert.equal(result.messages[0].text, 'Ready ＠lead ＠all');
  assert.deepEqual(app.store.messages(1, 'dm-' + id)[0].mentions, []);
  assert.ok(turns[0].command.args.includes('approval_policy="never"'));
  assert.ok(turns[0].command.args.includes('test-model'));
  assert.match(turns[0].prompt, /name: pr-analysis/);
  assert.doesNotMatch(turns[0].prompt, /name: worker|Draft <script>/);
  assert.equal((await user(path + '/step', result.steps[0])).status, 403);
  assert.equal((await user(path + '/ask', { target: 'missing', question: 'Why?' })).status, 400);
  for (const target of ['reload', { file: 1, hunk: 1, side: 'new', start: 2, end: 3 }]) {
    assert.equal((await user(path + '/ask', { target, question: 'Why?\nHow?' })).status, 201);
    await wait();
  }
  assert.equal(turns[1].agent.sessionId, 'test-session');
  assert.match(turns[1].message.text, /route reload/);
  assert.match(turns[2].message.text, /file 1 hunk 1 new lines 2–3/);
  assert.doesNotMatch(turns[2].message.text, /@lead/);
  assert.equal((await user(path)).body.messages.at(-1).text, 'The draft is saved.');
  const archived = archivedItems({ tasks: [], agents: app.store.agents(), conversations: app.store.conversations() });
  assert.ok(archived.agents.has(id) && archived.conversations.has('dm-' + id));
});

test('analysis turns are isolated from team chat, other PRs, tasks and user-only tools', async (t) => {
  const { app, open, user, agent } = await pullFixture(t);
  app.runner.holdTurns = true;
  const { snapshot } = await open();
  const request = { snapshot, adapter: 'codex' };
  const [
    {
      body: { id },
    },
    conflict,
  ] = await Promise.all([user('/api/pulls/analyze', request), user('/api/pulls/analyze', request)]);
  assert.equal(conflict.status, 409);
  const worker = agent(id);
  const path = '/api/pulls/runs/' + id;
  assert.equal((await worker(path)).status, 403);
  app.runner.active.set(id, /** @type {any} */ ({ conversationId: 'dm-' + id }));
  try {
    assert.equal((await worker(path)).status, 200);
    for (const [route, data] of [
      ['/api/pulls/runs/pr-123'],
      ['/api/pulls/open', { url }],
      ['/api/pulls'],
      [path + '/ask', { target: null, question: '@lead' }],
      ['/api/visuals', { source: '# Unsafe' }],
      ['/api/messages', { conversationId: 'common', text: '@lead' }],
      ['/api/messages', { conversationId: 'dm-lead', text: '@lead' }],
      ['/api/messages', { conversationId: 'dm-' + id, text: '@lead' }],
      ['/api/history?conversation=common'],
      ['/api/conversations'],
      ['/api/agents'],
      ['/api/tasks', {}],
      ['/api/waiting', {}],
      ['/api/digest', {}],
      ['/api/events'],
    ])
      assert.equal((await worker(route, data)).status, 403, String(route));
    const step = await guideSteps();
    const submit = (record) => worker(path + '/step', record);
    assert.equal((await submit(step[0])).body.seq, 1);
    assert.equal((await submit(step[0])).body.seq, 1);
    assert.equal((await submit({ ...step[0], title: 'overwrite' })).status, 409);
    assert.equal((await submit(step[3])).status, 400);
    assert.equal((await submit(step.at(-1))).status, 400);
    assert.equal((await user('/api/agents/' + id, { adapter: 'claude' }, 'PATCH')).status, 403);
    assert.equal(
      (await user('/api/conversations', { id: 'attack', kind: 'room', name: 'Room', members: [id] })).status,
      403,
    );
    assert.ok(!app.store.conversation('common').members.includes(id));
    assert.equal(app.chat.options.joinsCommon(id), false);
    app.store.addMessage(crypto.randomUUID(), 'user', '@all update', 'common');
    assert.equal(app.store.agent(id).pending, 1);
    app.store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual' });
    const other = agent('lead');
    assert.equal((await other(path)).status, 403);
    assert.equal(
      (await other('/api/agents')).body.some((a) => a.id === id),
      false,
    );
  } finally {
    app.runner.active.clear();
  }
});

test('fact citations, route dependencies and corrections are validated against the pinned diff', async () => {
  const { outline } = await fetchPull('example/app/21', async (_path, raw) => (raw ? diff : JSON.stringify(metadata)));
  const log = await guideSteps();
  const claim = log[1];
  for (const anchor of [
    { file: 1 },
    { file: 1, hunk: 1 },
    { file: 3 },
    { file: 1, hunk: 1, side: 'old', start: 2, end: 3 },
  ])
    assert.throws(() => checkStep({ ...claim, anchors: [anchor] }, [], outline));
  assert.throws(() => checkStep({ ...claim, why: 'invisible\u200b' }, [], outline));
  const edit = { v: 1, kind: 'revise', id: 'fixed', step: { ...claim, title: 'Revised' } };
  checkStep(edit, log, outline);
  log.push(edit);
  assert.equal(activeSteps(log)[1].title, 'Revised');
  const remove = { v: 1, kind: 'retract', id: 'remove', target: claim.id };
  assert.throws(() => checkStep(remove, log, outline), /routes/);
  for (const item of log.filter((s) => s.kind === 'route' || s.claims?.includes(claim.id))) {
    const retract = { ...remove, id: 'remove-' + item.id, target: item.id };
    checkStep(retract, log, outline);
    log.push(retract);
  }
  checkStep(remove, log, outline);
  assert.ok(!activeSteps([...log, remove]).some((step) => step.id === claim.id));
});

test('related tests have the same bounds as cited code and cannot replace a factual citation', async () => {
  const { outline } = await fetchPull('example/app/21', async (_path, raw) => (raw ? diff : JSON.stringify(metadata)));
  const claim = (await guideSteps())[1];
  const line = { file: 1, hunk: 1, side: 'new', start: 3, end: 3 };
  checkStep({ ...claim, tests: [line] }, [], outline);
  assert.throws(() => checkStep({ ...claim, tests: [{ ...line, end: 4 }] }, [], outline), /within new lines/);
  assert.throws(() => checkStep({ ...claim, tests: [line], anchors: [{ file: 1 }] }, [], outline), /fact needs/);
  assert.throws(() => checkStep({ ...claim, tests: Array(50).fill(line) }, [], outline), /50/);
});
