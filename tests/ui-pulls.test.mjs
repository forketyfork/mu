import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, initialState, settle } from './ui-fixture.mjs';
import { fetchPull } from '../src/pull-snapshot.mjs';
import { url, metadata, diff, sampleSteps } from './pulls-fixture.mjs';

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

test('a completed story can be scrubbed and questioned from a range or a claim without mixing PR text into the question', async (t) => {
  const steps = await sampleSteps();
  const { summary, files, outline } = await fetchPull('example/app/21', async (_path, raw) =>
    raw ? diff : JSON.stringify(metadata),
  );
  const sent = [];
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
          runs: [{ id: 'pr-aaa', status: 'complete' }],
        });
      if (path.endsWith('/ask')) {
        sent.push(JSON.parse(options.body));
        return Response.json({ id: 3 });
      }
      if (path.startsWith('/api/pulls/runs/'))
        return Response.json({
          status: 'complete',
          steps: path.endsWith('after=0') ? steps : [],
          read: [1, 2],
          messages: [],
        });
      return null;
    },
  });
  await settle();
  assert.equal($('.pr-error').textContent, '');
  assert.equal($('#pulls h1').textContent, metadata.title);
  assert.equal($('#pulls img, #pulls script'), null);
  assert.equal($('.pr-coverage-caption').textContent, '2 files read · 2 / 2 hunks cited');
  const scrub = $('.pr-scrub');
  scrub.value = '2';
  scrub.dispatchEvent(new window.Event('input'));
  assert.equal($('.pr-lane'), null);
  $('.pr-scrub').parentElement.querySelector('button').click();
  assert.ok($('.pr-lane'));
  $('[data-new="2"]').click();
  $('[data-new="3"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: true }));
  $('.pr-selection-tools button').click();
  assert.match($('.pr-excerpt').textContent, /save\(text\)\n\/\/ <img/);
  $('.pr-ask textarea').value = 'What changed?\nAnd why?';
  $('.pr-ask button').click();
  await settle();
  assert.deepEqual(sent[0], {
    question: 'What changed?\nAnd why?',
    target: { file: 1, hunk: 1, side: 'new', start: 2, end: 3 },
  });
  $('.pr-stop summary').click();
  $('.pr-stop .pr-action').click();
  assert.equal($('.pr-quote').textContent, 'Save on input');
});
