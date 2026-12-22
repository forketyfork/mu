import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, settle } from './ui-fixture.mjs';

test('the Brag doc page shows the text of its pages, and says when a scale has none', async (t) => {
  const files = {
    days: [{ key: '2026-11-06', source: 'The team shipped the **view**.![](https://example.com/a.png)' }],
    weeks: [],
    months: [],
    skipped: [],
  };
  const ui = await fixture(t, {
    route: (path) =>
      path === '/api/brag' ? /** @type {any} */ ({ ok: true, status: 200, json: async () => files }) : null,
  });
  ui.click('.rail-link[data-view="brag"]');
  await settle();
  assert.equal(ui.$('#brag-error').hidden, true, ui.$('#brag-error').textContent);
  assert.match(ui.$('#brag-periods .brag-heading').textContent, /6 November 2026$/);
  assert.equal(ui.$('#brag-periods .brag-text').textContent.trim(), 'The team shipped the view.');
  assert.equal(ui.$('#brag-periods img'), null, 'a page cannot make the browser fetch an image');

  ui.click('[data-brag-scale="week"]');
  assert.match(ui.$('#brag-periods').textContent, /^No weekly summaries yet/);
});
