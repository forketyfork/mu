import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, initialState, settle } from './ui-fixture.mjs';
import { readingOrder } from '../public/pull-story.js';
import { fetchPull } from '../src/pull-snapshot.mjs';
import { url, metadata, diff, sampleSteps, guideSteps } from './pulls-fixture.mjs';

test('both layouts decorate PR links in chat and tasks without making controls from arbitrary text', async (t) => {
  const initial = initialState();
  initial.messages[0].text = `[Review](${url}/files#abc) and ${url} or \`${url}\` or https://github.com/o/r/issues/2`;
  Object.assign(initial.tasks[0], { description: 'See ' + url });
  const { $, window } = await fixture(t, { initial, hash: '#team-chat' });
  for (const layout of [true, false]) {
    window.document.documentElement.classList.toggle('reimagined', layout);
    assert.equal(window.document.querySelectorAll('#messages .pull-lens').length, 2);
    assert.equal($('#messages .pull-lens').previousElementSibling.href, url + '/files#abc');
    assert.equal($('.task-description .pull-lens').getAttribute('href'), '#pulls/example/app/21');
  }
});

async function openGuide(t, steps, changes = [], run = { status: 'complete', read: [1, 2, 3] }, paths = []) {
  const { summary, files, outline } = await fetchPull('example/app/21', async (_path, raw) =>
    raw ? diff : JSON.stringify(metadata),
  );
  const sent = [];
  paths.forEach((path, i) => {
    files[i].path = outline[i].path = path;
  });
  const { $, window } = await fixture(t, {
    reduced: true,
    hash: '#pulls/example/app/21',
    route: (path, options) => {
      if (path === '/api/pulls/open')
        return Response.json({
          ...summary,
          files,
          outline,
          snapshot: 1,
          revisions: [{ id: 1, head: metadata.head.sha }],
          adapters: ['codex'],
          runs: [{ id: 'pr-aaa', status: run.status }],
        });
      if (path.endsWith('/ask')) {
        sent.push(JSON.parse(options.body));
        return Response.json({ id: 3 });
      }
      if (path.startsWith('/api/pulls/runs/'))
        return Response.json({
          ...run,
          steps: path.endsWith('after=0') ? steps : changes.splice(0),

          messages: [],
        });
      return null;
    },
  });
  await settle();
  assert.equal($('.pr-error').textContent, '');
  return { $, window, sent };
}

test('only further implementation ranges belong under Additional evidence', async (t) => {
  const steps = await guideSteps();
  steps[1].anchors.push(...steps[2].anchors);
  const { $ } = await openGuide(t, steps);
  const extra = $('.pr-evidence');
  assert.equal(extra.open, false);
  assert.match(extra.querySelector('summary').textContent, /Additional evidence/);
  extra.querySelector('summary').click();
  await settle();
  assert.match(extra.querySelector('code').textContent, /restore/);
  assert.equal($('.pr-tests').open, false);
});

test('docs and tests in mixed citations never displace code and fold under their topic, not under a step', async (t) => {
  const steps = await guideSteps();
  const claim = steps[1];
  claim.anchors.unshift(...steps[2].anchors, ...claim.tests);
  claim.tests = [];
  const { $ } = await openGuide(t, steps, [], undefined, [
    'editor.js',
    'docs/storage.md',
    'src/commonTest/ReloadTest.kt',
  ]);
  assert.match($('.pr-step > .pr-preview').textContent, /editor.js/);
  assert.equal($('.pr-evidence'), null);
  for (const { style, title, code } of [
    { style: 'pr-tests', title: 'Tests', code: /reloadAfterEdit/ },
    { style: 'pr-docs', title: 'Documentation', code: /restore/ },
  ]) {
    const group = $('.pr-topic > .' + style);
    assert.equal(group.open, false);
    assert.ok(group.querySelector('summary').textContent.includes(title));
    assert.equal(group.querySelector('code'), null);
    group.querySelector('summary').click();
    await settle();
    assert.match(group.querySelector('code').textContent, code);
    group.querySelector('summary').click();
    assert.equal(group.open, false);
  }
  assert.equal($('[data-step="restore"] > .pr-preview'), null);
  assert.equal($('.pr-step .pr-tests, .pr-step .pr-docs'), null);
  assert.equal($('.pr-reading > .pr-tests, .pr-reading > .pr-docs'), null);
});

test('uncited docs and test hunks fold under Also changed with full diff links', async (t) => {
  const steps = (await guideSteps()).slice(0, 2);
  delete steps[1].tests;
  const { $ } = await openGuide(t, steps, [], undefined, [
    'editor.js',
    'docs/auto-merge/architecture.md',
    'backend/test/services/observer.spec.ts',
  ]);
  assert.equal($('.pr-reading > .pr-tests, .pr-reading > .pr-docs'), null);
  assert.equal($('.pr-extra').open, false);
  $('.pr-extra summary').click();
  for (const style of ['pr-tests', 'pr-docs']) {
    const group = $('.pr-extra > .' + style);
    assert.equal(group.open, false);
    group.querySelector('summary').click();
    await settle();
    assert.ok(group.querySelector('code'));
    group.querySelector('.pr-full').click();
    assert.ok($('.pr-diff .pr-hunk.pr-selection'));
    $('.pr-guide-tab').click();
  }
});

test('the guide shows cited lines, keeps tests folded, opens the full diff and asks about ranges and steps', async (t) => {
  const steps = await guideSteps();
  const { $, window, sent } = await openGuide(t, steps);
  assert.equal($('#pulls h1').textContent, metadata.title);
  assert.equal($('#pulls img, #pulls script'), null);
  assert.equal($('.pr-scrub, .pr-marker, .pr-pin'), null);
  assert.equal($('.pr-guide').hidden, false);
  assert.equal($('.pr-canvas').hidden, true);
  assert.equal($('.pr-outline .pr-jump').textContent, 'Save on input');
  assert.equal($('.pr-step .pr-line code').textContent, 'save(text)');
  assert.equal($('.pr-tests').open, false);
  $('.pr-tests summary').click();
  await settle();
  assert.match($('.pr-tests code').textContent, /reloadAfterEdit/);
  assert.match($('.pr-step').textContent, /⟦U\+202E⟧/);
  $('.pr-step .pr-full').click();
  assert.equal($('.pr-guide').hidden, true);
  assert.equal($('.pr-diff .pr-selection code').textContent, 'save(text)');
  $('.pr-guide-tab').click();
  assert.equal($('.pr-tests').open, true);
  $('.pr-guide [data-new="2"]').click();
  $('.pr-guide [data-new="3"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: true }));
  $('.pr-selection-tools button').click();
  assert.match($('.pr-excerpt').textContent, /save\(text\)\n\/\/ <img/);
  $('.pr-ask textarea').value = 'What changed?\nAnd why?';
  $('.pr-ask button').click();
  await settle();
  assert.deepEqual(sent[0], {
    question: 'What changed?\nAnd why?',
    target: { file: 1, hunk: 1, side: 'new', start: 2, end: 3 },
  });
  $('.pr-step .pr-ask-step').click();
  assert.equal($('.pr-quote').textContent, 'Save on input');
});

test('angles share live guide claims, test ranges and question addresses, keeping diagram state across tabs', async (t) => {
  const steps = await guideSteps();
  const scenario = steps.find((s) => s.kind === 'scenario');
  const { $, window, sent } = await openGuide(t, steps, [
    { kind: 'revise', step: { ...scenario, basis: 'inference', after: 'May restore <img src=x>' } },
    { kind: 'revise', step: { ...steps[2], title: 'Reopen the draft' } },
    { kind: 'retract', target: 'isolation' },
  ]);
  assert.equal($('.pr-check'), null, 'a verification recipe is not a guide finding');
  assert.equal($('.pr-scene'), null);
  $('.pr-architecture-tab').click();
  const frame = $('.pr-scene');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('src'), '/visual/frame.html');
  $('.pr-check-tab').click();
  assert.match($('.pr-angle-check').textContent, /No test cited/);
  $('.pr-test-link').click();
  assert.match($('.pr-diff .pr-selection').textContent, /reloadAfterEdit/);
  $('.pr-architecture-tab').click();
  assert.equal($('.pr-scene'), frame);
  assert.equal($('.pr-selection-tools').hidden, true);
  $('.pr-scenario-tab').click();
  assert.match($('.pr-pair p').textContent, /disappears/);
  $('.pr-angle-scenario button').click();
  $('.pr-ask textarea').value = 'How?';
  $('.pr-ask button').click();
  await settle();
  assert.deepEqual(sent, [{ question: 'How?', target: scenario.id }]);
  assert.match($('.pr-angle-scenario').textContent, /Inference.*May restore <img src=x>/);
  assert.equal($('.pr-angle img'), null);
  const link = $('.pr-angle-scenario .pr-flow:last-child button:last-child');
  assert.match(link.textContent, /Reopen the draft/);
  link.click();
  assert.equal(window.document.activeElement.dataset.step, 'restore');
  $('.pr-check-tab').click();
  assert.doesNotMatch($('.pr-angle-check').textContent, /No test cited/);
});

test('an explicit architecture assessment is distinct from a saved or unfinished run with no assessment', async (t) => {
  const steps = await guideSteps();
  const architecture = steps.find((s) => s.kind === 'architecture');
  architecture.scene = null;
  architecture.why = 'Only labels changed.';
  const { $ } = await openGuide(t, steps);
  $('.pr-architecture-tab').click();
  assert.match($('.pr-angle-architecture').textContent, /No architectural change.*Only labels changed/);
  assert.equal($('.pr-scene'), null);
  const old = await openGuide(
    t,
    steps.filter((s) => !s.claims),
  );
  old.$('.pr-architecture-tab').click();
  assert.match(old.$('.pr-angle-architecture').textContent, /Analyze again/);
  const partial = await openGuide(t, [], [], { status: 'working', read: [] });
  partial.$('.pr-architecture-tab').click();
  assert.match(partial.$('.pr-angle-architecture').textContent, /Waiting/);
});

test('a short guide marks the chosen step even when there is no room to scroll it to the top', async (t) => {
  const { $ } = await openGuide(t, await guideSteps());
  for (const [i, id] of ['save', 'restore'].entries()) {
    const card = $('[data-step="' + id + '"]');
    card.getBoundingClientRect = () => ({ top: 100 + i * 160, bottom: 260 + i * 160 });
  }
  $('.pr-jump:last-child').click();
  assert.equal($('.pr-jump[aria-current]').textContent, 'Read on open');
});

test('saved guides fold mixed test paths, prioritize uncertain changes and keep open evidence across updates', async (t) => {
  const steps = await guideSteps();
  const claim = steps[1];
  claim.anchors.unshift(...claim.tests);
  delete claim.tests;
  const concern = {
    kind: 'concern',
    id: 'warn',
    title: 'Empty drafts',
    why: 'Check empty drafts.',
    risk: 'low',
    anchors: [{ file: 2 }],
  };
  steps[2].basis = 'inference';
  steps.push(concern);
  const { $ } = await openGuide(t, steps, [{ kind: 'retract', target: concern.id }]);
  assert.match($('.pr-step .pr-preview').textContent, /editor.js/);

  assert.match($('.pr-check').textContent, /Read on open/);
  $('.pr-check:last-child button').click();
  assert.equal($('.pr-extra').open, true);
  $('.pr-tests summary').click();
  await settle();
  assert.match($('.pr-tests').textContent, /draft.test.js/);
  $('.pr-step .pr-ask-step').click();
  $('.pr-ask textarea').value = 'Still an issue?';
  $('.pr-ask button').click();
  await settle();
  assert.equal($('.pr-extra'), null);
  assert.equal($('.pr-tests').open, true);
});

test('overlapping scenarios produce one reading order with bounded topics and no lost explanations', () => {
  const claims = Array.from({ length: 20 }, (_, i) => ({ kind: 'claim', id: 'c' + i }));
  const routes = Array.from({ length: 6 }, (_, i) => ({
    kind: 'route',
    id: 'r' + i,
    stops: claims.slice(i * 3, i * 3 + 6).map((c) => ({ claim: c.id })),
  }));
  const { topics, extra, extraRoutes } = readingOrder([...claims, ...routes]);
  assert.equal(topics.length, 3);
  assert.ok(topics.every((t) => t.items.length <= 5));
  assert.deepEqual([...topics.flatMap((t) => t.items), ...extra], claims);
  assert.deepEqual(extraRoutes, routes.slice(3));
});

test('before the first step the guide shows the fetched snapshot and real file reads, including a terminal error', async (t) => {
  const { $ } = await openGuide(t, [], [], { status: 'working', read: [3, 1] });
  assert.match($('.pr-wait').textContent, /Diff ready/);
  assert.match($('.pr-wait').textContent, /2 of 3 files read/);
  assert.match($('.pr-wait').textContent, /editor.js/);
  assert.doesNotMatch($('.pr-wait').textContent, /storage.js/);
  const failed = await openGuide(t, [], [], { status: 'error', read: [], error: 'Could not start the worker' });
  assert.equal(failed.$('.pr-wait'), null);
  assert.match(failed.$('.pr-guide-status').textContent, /Could not start the worker/);
});

test('the context opens first with its terms and diagram, and a reader can ask about it', async (t) => {
  const steps = await sampleSteps();
  const context = steps.find((s) => s.kind === 'context');
  const { $, window, sent } = await openGuide(t, steps);
  const all = (selector) => [...window.document.querySelectorAll(selector)];
  const tabs = all('.pr-tabs .pr-tab').map((tab) => tab.textContent.replace(/ · .*/, ''));
  assert.deepEqual(tabs, ['Context', 'Guide', 'Architecture', 'Scenarios', 'Checks', 'Full diff']);
  assert.equal($('.pr-context-tab').getAttribute('aria-pressed'), 'true');
  assert.equal($('.pr-guide').hidden, true);
  assert.equal($('.pr-angle-context').hidden, false);
  assert.equal($('.pr-angle-context h2').textContent, context.title);
  assert.deepEqual(
    all('.pr-angle-context .pr-angle-item > p').map((p) => p.textContent),
    context.background,
  );
  assert.deepEqual(
    all('.pr-terms dt').map((dt) => dt.textContent),
    context.terms.map((item) => item.term),
  );
  assert.equal($('.pr-angle-context .pr-scene').getAttribute('sandbox'), 'allow-scripts');
  $('.pr-angle-context .pr-action').click();
  assert.equal($('.pr-quote').textContent, context.title);
  assert.equal($('.pr-excerpt').textContent, context.background[0]);
  $('.pr-ask textarea').value = 'What is a draft?';
  $('.pr-ask button').click();
  await settle();
  assert.deepEqual(sent, [{ question: 'What is a draft?', target: context.id }]);
});

test('a context without a diagram or terms shows only its text', async (t) => {
  const steps = await sampleSteps();
  const context = steps.find((s) => s.kind === 'context');
  Object.assign(context, { scene: null, terms: [] });
  const { $ } = await openGuide(t, steps);
  assert.equal($('.pr-angle-context .pr-scene'), null);
  assert.equal($('.pr-angle-context .pr-terms'), null);
  assert.match($('.pr-angle-context').textContent, /page reload lost it/);
});

test('an analysis without context opens on the guide, and a running one waits on the context tab', async (t) => {
  const old = await openGuide(t, await guideSteps());
  assert.equal(old.$('.pr-guide').hidden, false);
  assert.equal(old.$('.pr-context-tab').getAttribute('aria-pressed'), 'false');
  old.$('.pr-context-tab').click();
  assert.match(old.$('.pr-angle-context').textContent, /does not include the Context view/);
  const running = await openGuide(t, [], [], { status: 'working', read: [] });
  assert.equal(running.$('.pr-angle-context').hidden, false);
  assert.match(running.$('.pr-angle-context').textContent, /Waiting/);
});

test('a run that ends without context moves a waiting reader to the guide but not one who chose a tab', async (t) => {
  const waiting = { status: 'working', read: [] };
  const first = await openGuide(t, [], [], waiting);
  const chosen = await openGuide(t, [], [], waiting);
  chosen.$('.pr-check-tab').click();
  waiting.status = 'complete';
  await new Promise((resolve) => chosen.window.setTimeout(resolve, 1200));
  assert.equal(first.$('.pr-guide').hidden, false);
  assert.equal(chosen.$('.pr-angle-check').hidden, false);
  assert.equal(chosen.$('.pr-guide').hidden, true);
});

test('each topic folds the tests and documentation of its part with the explanation the worker gave', async (t) => {
  const steps = await guideSteps();
  const route = steps.find((s) => s.kind === 'route');
  route.docs = {
    why: 'The note says where drafts live.',
    anchors: [{ file: 2, hunk: 1, side: 'new', start: 8, end: 8 }],
  };
  const { $, window } = await openGuide(t, steps, [], undefined, ['editor.js', 'docs/storage.md', 'draft.test.js']);
  assert.equal($('.pr-topic-title').textContent, route.title);
  assert.equal($('.pr-reading > .pr-tests, .pr-reading > .pr-docs'), null);
  const tests = $('.pr-topic > .pr-tests');
  const docs = $('.pr-topic > .pr-docs');
  assert.equal(tests.open, false);
  assert.equal(docs.open, false);
  assert.equal(tests.querySelector('.pr-count').textContent, '1', 'the claim and the route cite one range once');
  assert.equal(tests.querySelector('.pr-note'), null, 'nothing is read before the fold opens');
  tests.querySelector('summary').click();
  docs.querySelector('summary').click();
  await settle();
  assert.equal(tests.querySelector('.pr-note').textContent, route.tests.why);
  assert.match(tests.querySelector('code').textContent, /reloadAfterEdit/);
  assert.equal(docs.querySelector('.pr-note').textContent, route.docs.why);
  assert.match(docs.querySelector('code').textContent, /restore/);
  assert.equal(window.document.querySelectorAll('.pr-step .pr-tests, .pr-step .pr-docs').length, 0);
});

test('a fold stays open when a new step rebuilds the guide', async (t) => {
  const steps = await guideSteps();
  const claim = steps.find((s) => s.id === 'save');
  const { $ } = await openGuide(t, steps, [{ kind: 'revise', step: { ...claim, title: 'Write on input' } }], {
    status: 'working',
    read: [1, 2, 3],
  });
  $('.pr-topic > .pr-tests summary').click();
  await settle();
  assert.match($('.pr-topic > .pr-tests .pr-note').textContent, /reloads/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal($('[data-step="save"] h3').textContent, 'Write on input');
  assert.equal($('.pr-topic > .pr-tests').open, true);
  assert.match($('.pr-topic > .pr-tests .pr-note').textContent, /reloads/);
});

test('tests and documentation that fit no topic are explained under Also changed', async (t) => {
  const steps = await guideSteps();
  for (const step of steps) step.tests = undefined;
  steps.push({
    v: 1,
    kind: 'other',
    id: 'rest',
    tests: {
      why: 'The reload test covers no single step.',
      anchors: [{ file: 3, hunk: 1, side: 'new', start: 1, end: 1 }],
    },
  });
  const { $ } = await openGuide(t, steps);
  assert.equal($('.pr-topic .pr-tests'), null);
  const more = $('.pr-reading > .pr-extra');
  assert.equal(more.open, false);
  more.querySelector('summary').click();
  const group = more.querySelector('.pr-tests');
  group.querySelector('summary').click();
  await settle();
  assert.equal(group.querySelector('.pr-note').textContent, 'The reload test covers no single step.');
  assert.match(group.querySelector('code').textContent, /reloadAfterEdit/);
  assert.equal($('.pr-reading > .pr-tests'), null);
});

test('overlapping ranges of one hunk fold as one range that keeps every cited line', async (t) => {
  const steps = await guideSteps();
  const route = steps.find((s) => s.kind === 'route');
  const claim = steps.find((s) => s.id === 'save');
  route.tests = {
    why: 'The first lines of the edit.',
    anchors: [{ file: 1, hunk: 1, side: 'new', start: 1, end: 2 }],
  };
  claim.tests = [{ file: 1, hunk: 1, side: 'new', start: 2, end: 3 }];
  const { $ } = await openGuide(t, steps);
  const tests = $('.pr-topic > .pr-tests');
  assert.equal(tests.querySelector('.pr-count').textContent, '1');
  tests.querySelector('summary').click();
  await settle();
  const previews = tests.querySelectorAll('.pr-preview');
  assert.equal(previews.length, 1);
  assert.match(previews[0].querySelector('strong').textContent, /new 1–3/);
  assert.equal(previews[0].querySelectorAll('.pr-line').length, 3);
});

test('a route outside the topics still explains its tests under Also changed', async (t) => {
  const steps = await guideSteps();
  const first = steps.find((s) => s.kind === 'route');
  steps.splice(steps.indexOf(first) + 1, 0, {
    ...first,
    id: 'again',
    title: 'Once more',
    tests: { why: 'Covers a second look at the reload.', anchors: first.tests.anchors },
  });
  const { $, window } = await openGuide(t, steps);
  assert.equal(
    window.document.querySelectorAll('.pr-topic').length,
    1,
    'the second route has no claim left for a topic of its own',
  );
  const more = $('.pr-reading > .pr-extra');
  more.querySelector('summary').click();
  const group = more.querySelector('.pr-tests');
  group.querySelector('summary').click();
  await settle();
  assert.equal(group.querySelector('.pr-note').textContent, 'Once more · Covers a second look at the reload.');
  assert.match(group.querySelector('code').textContent, /reloadAfterEdit/);
});

test('a saved run that cites tests only in its claims folds them under the topic without a note', async (t) => {
  const steps = await guideSteps();
  const route = steps.find((s) => s.kind === 'route');
  route.tests = undefined;
  const { $ } = await openGuide(t, steps);
  const tests = $('.pr-topic > .pr-tests');
  tests.querySelector('summary').click();
  await settle();
  assert.equal(tests.querySelector('.pr-note'), null);
  assert.match(tests.querySelector('code').textContent, /reloadAfterEdit/);
  assert.equal($('.pr-reading > .pr-tests, .pr-reading > .pr-docs'), null);
});

test('a Mermaid diagram sits among the sentences of every view, in its own sandboxed frame sized by its page', async (t) => {
  const flow = (name) => `\`\`\`mermaid\nflowchart LR\n  Editor --> ${name}\n\`\`\``;
  const steps = await sampleSteps();
  const by = (kind) => steps.find((s) => s.kind === kind);
  by('context').background[0] = 'The editor keeps drafts.\n' + flow('Context');
  by('claim').why = 'Each edit writes the draft.\n' + flow('Claim') + '\nIt is keyed by document.';
  by('architecture').why = 'Storage owns the copy.\n' + flow('Architecture');
  by('scenario').after = 'The text returns.\n' + flow('Scenario');
  by('check').expect = 'The last text returns.\n' + flow('Check');
  by('route').tests = { ...by('route').tests, why: 'The test reloads.\n' + flow('Route') };
  const { $, window } = await openGuide(t, steps);
  const all = (selector) => [...window.document.querySelectorAll(selector)];
  const frame = (selector) => $(selector + ' .pr-diagram');
  assert.equal(frame('.pr-angle-context').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame('.pr-angle-context').getAttribute('src'), '/visual/frame.html');
  assert.deepEqual(
    all('.pr-angle-context .pr-angle-item > p').map((p) => p.textContent),
    ['The editor keeps drafts.', ...by('context').background.slice(1)],
  );
  assert.deepEqual(
    all('.pr-step[data-step="save"] > p, .pr-step[data-step="save"] > iframe').map((e) => e.localName),
    ['p', 'iframe', 'p'],
  );
  for (const tab of ['architecture', 'scenario', 'check']) {
    $('.pr-' + tab + '-tab').click();
    assert.ok(frame('.pr-angle-' + tab), tab + ' draws its diagram');
    assert.doesNotMatch($('.pr-angle-' + tab).textContent, /mermaid|flowchart/);
  }
  assert.match($('.pr-angle-scenario .pr-pair').textContent, /The text returns\./);
  $('.pr-guide-tab').click();
  $('.pr-tests > summary').click();
  await settle();
  assert.ok($('.pr-tests .pr-note .pr-diagram'));
  assert.match($('.pr-tests .pr-note p').textContent, /^The test reloads\.$/);
  assert.doesNotMatch($('.pr-guide').textContent, /flowchart/);

  const picture = $('.pr-step[data-step="save"] .pr-diagram');
  const resize = (data, source = picture.contentWindow) =>
    window.dispatchEvent(new window.MessageEvent('message', { data, source }));
  resize({ type: 'height', height: 321.2 });
  assert.equal(picture.style.height, '322px');
  resize({ type: 'height', height: 99999 });
  assert.equal(picture.style.height, '1200px');
  for (const data of [
    { type: 'height', height: 0 },
    { type: 'height', height: -5 },
    { type: 'height', height: '10' },
    { type: 'height', height: Infinity },
    { type: 'other', height: 10 },
    null,
  ])
    resize(data);
  assert.equal(picture.style.height, '1200px', 'a message that is no height leaves the size alone');
  resize({ type: 'height', height: 50 }, window);
  assert.equal(picture.style.height, '1200px', 'only the frame that shows the diagram sizes it');
});
