import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, until } from './support.mjs';
import { pullFixture, sampleSteps } from '../pulls-fixture.mjs';

test('a topic of the guide stands apart from what ends the topic before it and above its steps', async (t) => {
  const { app, base, user, open, source } = await pullFixture(t, {
    run: async ({ cli }) => {
      const steps = await sampleSteps();
      const claim = steps.find((s) => s.id === 'save');
      const more = ['key', 'clear', 'flag'].map((id) => ({ ...claim, id, title: 'Step ' + id, tests: undefined }));
      const route = {
        ...steps.find((s) => s.kind === 'route'),
        id: 'cleanup',
        title: 'After sending',
        tests: undefined,
        stops: [
          { claim: 'key', verb: 'Find' },
          { claim: 'clear', verb: 'Clear' },
        ],
      };
      for (const step of [
        ...steps.filter((s) => s.kind !== 'finish'),
        ...more,
        route,
        { v: 1, kind: 'finish', id: 'end' },
      ])
        await cli('step', '--json', JSON.stringify(step));
    },
  });
  source.diff += `diff --git a/unread.js b/unread.js
new file mode 100644
--- /dev/null
+++ b/unread.js
@@ -0,0 +1 @@
+cited()
`;
  source.metadata.changed_files++;
  source.metadata.additions++;
  const { snapshot } = await open();
  const launch = await user('/api/pulls/analyze', { snapshot, adapter: 'codex' });
  assert.equal(launch.status, 201);
  await until('complete analysis', async () => (await user('/api/pulls/runs/' + launch.body.id)).body.complete, 5000);
  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async (expression) => {
    const result = await browser.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  await browser.send(
    'Page.navigate',
    { url: base + '/?token=' + app.identity.token + '#pulls/example/app/21' },
    sessionId,
  );
  await until('guide', () => evaluate("!!document.querySelector('.pr-guide .pr-step')"));
  await click('.pr-guide-tab');

  // Per topic: the space between its heading and what was drawn above it, the space between that heading and its first
  // step, and the lines in the first of the two.
  const layout = () =>
    evaluate(`[...document.querySelectorAll('.pr-topic')].map((topic) => {
      const box = (element) => element.getBoundingClientRect();
      const text = (element) => { const range = document.createRange(); range.selectNodeContents(element); return range.getBoundingClientRect(); };
      const [title, step] = [topic.querySelector('h2'), topic.querySelector('.pr-step h3')];
      const before = topic.previousElementSibling?.lastElementChild;
      const width = (element, side) => parseFloat(getComputedStyle(element)['border' + side + 'Width']);
      const isStep = before?.matches('.pr-step');
      const end = before && (isStep ? box(before.lastElementChild) : box(before)).bottom;
      return {
        title: title.textContent,
        endsWith: before && (isStep ? 'step' : before.className),
        above: before ? text(title).top - end : text(title).top - box(document.querySelector('.pr-intro')).bottom,
        below: text(step).top - text(title).bottom,
        delimiter: width(topic, 'Top'),
        leftover: isStep ? width(before, 'Bottom') : 0,
        stepLine: width(document.querySelector('.pr-step'), 'Bottom'),
        sizes: [title, step].map((heading) => parseFloat(getComputedStyle(heading).fontSize)),
      };
    })`);
  const check = (topics) => {
    assert.deepEqual(
      topics.map((topic) => topic.endsWith ?? null),
      [null, 'pr-tests', 'step'],
    );
    for (const { title, above, below, delimiter, leftover, stepLine, sizes } of topics) {
      assert.ok(sizes[0] > sizes[1] * 1.25, title + ': the heading is a level above its steps, ' + sizes);
      if (title === topics[0].title) {
        assert.ok(above >= 16, 'the first topic keeps clear of the line under the summary, ' + above);
        assert.equal(delimiter, 0, 'the line under the summary is the only one above the first topic');
      } else {
        assert.ok(above > below * 1.5, `${title}: ${above} px above the heading, ${below} px below it`);
        assert.ok(delimiter > stepLine, title + ': the delimiter is stronger than the line between steps');
        assert.equal(leftover, 0, title + ': one line, not two, after a step');
      }
    }
  };
  check(await layout());
  await click('.pr-topic > .pr-tests summary');
  await until('the open tests', () => evaluate("!!document.querySelector('.pr-topic > .pr-tests .pr-preview')"));
  check(await layout());

  await evaluate("[...document.querySelectorAll('.pr-jump')].find((link) => link.textContent === 'Step key').click()");
  assert.equal(await evaluate("document.querySelector('.pr-jump[aria-current]').textContent"), 'Step key');
  await evaluate("[...document.querySelectorAll('.pr-outline .pr-action')].at(-1).click()");
  assert.equal(await evaluate("document.querySelector('.pr-quote').textContent"), 'After sending');
});
