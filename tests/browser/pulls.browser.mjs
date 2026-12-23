import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { startBrowser, until } from './support.mjs';
import { pullFixture, fakeAnalysis, url } from '../pulls-fixture.mjs';

test('PR lenses in both layouts, imports, animated analysis and a question on a selected range', async (t) => {
  const firstRead = Promise.withResolvers();
  const firstStep = Promise.withResolvers();
  const { app, base, turns, user, source } = await pullFixture(t, {
    run: async (turn) => {
      if (turn.turn === 1) {
        await firstRead.promise;
        await turn.cli('read', '--file', '1');
        await firstStep.promise;
      }
      await fakeAnalysis(turn);
    },
  });
  source.diff = source.diff
    .replaceAll('storage.js', 'storage.sql')
    .replace('-load()', '-SELECT old_draft')
    .replace('+restore()', '+SELECT draft');
  source.diff += `diff --git a/docs/storage.md b/docs/storage.md
new file mode 100644
--- /dev/null
+++ b/docs/storage.md
@@ -0,0 +1 @@
+Drafts survive a reload.
`;
  source.metadata.changed_files++;
  source.metadata.additions++;
  app.store.createAgent({ id: 'lead', role: 'lead', adapter: 'manual', cwd: process.cwd(), task: '' });
  app.store.addMessage(crypto.randomUUID(), 'lead', '[Open changes](' + url + '/files#one)', 'dm-lead');
  await user('/api/conversations', { kind: 'room', id: 'review', name: 'Review', members: ['lead'] });
  await user('/api/tasks', { title: 'Review', description: url, conversationId: 'review' });
  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.SHOTS, 'pull-' + name + '.png'), Buffer.from(data, 'base64'));
  };
  const el = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const visible = (selector) =>
    until(selector, () => evaluate('Boolean(' + el(selector) + '?.getClientRects().length)'));
  const click = async (selector) => {
    await visible(selector);
    await evaluate(el(selector) + '.click()');
  };
  const type = async (selector, text) => {
    await visible(selector);
    await evaluate(el(selector) + '.focus()');
    await send('Input.insertText', { text });
  };
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 880, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: base + '/?token=' + app.identity.token });
  await visible('.task-description .pull-lens');
  await click('[data-view="chat"]');
  await visible('#messages .pull-lens');
  await click('#layout-switch');
  await visible('#messages .pull-lens');
  assert.equal(await evaluate(el('#messages .pull-lens') + '.previousElementSibling.href'), url + '/files#one');
  await click('#messages .pull-lens');
  await visible('.pr-add');
  assert.equal(await evaluate("document.querySelectorAll('.pr-file').length"), 4);
  assert.equal(await evaluate("document.querySelector('#pulls img, #pulls script')"), null);
  await visible('.pr-diff code[data-language="javascript"] .hljs-comment');
  await visible('.pr-diff .pr-delete code[data-language="sql"] .hljs-keyword');
  await visible('.pr-diff .pr-add code[data-language="sql"] .hljs-keyword');
  assert.equal(await evaluate(el('.pr-diff .hljs-comment') + '.textContent'), '// <img src=x> @lead ⟦U+202E⟧');
  assert.equal(await evaluate(el('.pr-diff img')), null);
  const colors = () =>
    evaluate(`(()=>{
    const color=(selector,prop='color')=>getComputedStyle(document.querySelector(selector))[prop];
    return [color('.pr-add .hljs-keyword'),color('.pr-add code'),color('.pr-add','backgroundColor'),color('.pr-delete','backgroundColor')];
  })()`);
  const dark = await colors();
  assert.notEqual(dark[0], dark[1]);
  assert.notEqual(dark[2], dark[3]);
  await shot('diff');
  await evaluate(`document.querySelector('#reader-theme-options input[value="seed-2533678612"]').click()`);
  const light = await colors();
  assert.notEqual(light[0], dark[0]);
  assert.notEqual(light[0], light[1]);
  assert.notEqual(light[2], light[3]);
  await click('[data-view="pulls"]');
  await visible('.pr-entry');
  await type('.pr-shelf input', url.replace('/21', '/22'));
  await click('.pr-shelf button');
  await until('the newly imported pull', () =>
    evaluate("location.hash==='#pulls/example/app/22' && !!document.querySelector('.pr-file')"),
  );
  await click('.pr-head .button');
  const choose = async (id, value) => {
    const option = '#' + id + ' option[value="' + value + '"]';
    await until(option, () => evaluate('Boolean(' + el(option) + ')'));
    const index = await evaluate(el(option) + '.index');
    await click('#' + id + ' + .picker-trigger');
    await click('#' + id + ' ~ .picker-list .picker-option:nth-child(' + (index + 1) + ')');
  };
  assert.ok(await evaluate(el('#pr-revision + .picker-trigger') + '.getClientRects().length'));
  await choose('pr-adapter', 'claude');
  await until('Claude default', () => evaluate("!document.querySelector('#pr-model').disabled"));
  assert.match(await evaluate(el('.pr-start .pr-warning') + '.textContent'), /without a sandbox/);
  await shot('claude');
  await choose('pr-adapter', 'pi');
  assert.ok(await evaluate(el('.pr-start .primary') + '.disabled'));
  await choose('pr-model', ':custom');
  await type('.pr-start input', 'local/custom');
  await choose('pr-adapter', 'codex');
  await until('Codex models', () => evaluate("!!document.querySelector('#pr-model option[value=demo-model]')"));
  assert.equal(await evaluate(el('#pr-model') + '.value'), '');
  assert.equal(await evaluate(el('.pr-start input') + '.hidden'), true);
  await choose('pr-model', 'demo-model');
  await shot('pickers');
  try {
    await click('.pr-start .primary');
    await visible('.pr-angle-context .pr-empty');
    await click('.pr-guide-tab');
    await visible('.pr-wait .pr-ready');
    assert.match(await evaluate(el('.pr-phase') + '.textContent'), /first file/);
    assert.equal(await evaluate(el('.pr-latest') + '.textContent'), '');
    firstRead.resolve();
    await until('recorded file read', () => evaluate(el('.pr-latest') + `?.textContent.includes("editor.js")`));
    assert.equal(await evaluate(el('.pr-phase') + '.textContent'), '1 of 4 files read');
    const running = () =>
      evaluate(`(()=>{
        const analyze = document.querySelector('.pr-head .button.primary');
        const animations = (selector) =>
          (document.querySelector(selector)?.getAnimations() ?? []).map((a) => a.animationName);
        return {
          disabled: analyze.disabled,
          busy: analyze.getAttribute('aria-busy'),
          label: analyze.textContent,
          spinner: getComputedStyle(analyze, '::before').animationName,
          tabs: animations('.pr-tabs'),
          wait: animations('.pr-wait'),
        };
      })()`);
    const state = await running();
    assert.deepEqual(
      [state.disabled, state.busy, state.label, state.spinner, state.tabs, state.wait],
      [true, 'true', 'Analyze again', 'pr-spin', ['context-sweep'], ['context-sweep']],
    );
    await shot('reading');
    await send('Page.reload');
    await click('.pr-guide-tab');
    await visible('.pr-wait .pr-ready');
    const reloaded = await running();
    assert.deepEqual([reloaded.disabled, reloaded.spinner, reloaded.tabs], [true, 'pr-spin', ['context-sweep']]);
    await evaluate(`(()=>{
      const real = window.fetch;
      window.fetch = (input, ...rest) =>
        String(input.url ?? input).includes('/api/pulls/runs/') ? Promise.reject(new TypeError('offline')) : real(input, ...rest);
    })()`);
    await until('the failed poll to stop the animations', async () => (await running()).tabs.length === 0);
    const failed = await running();
    assert.deepEqual(
      [failed.disabled, failed.busy, failed.spinner, failed.wait],
      [false, 'false', 'none', []],
      'a failed poll leaves a usable button and no motion',
    );
    assert.match(await evaluate(el('.pr-error') + '.textContent'), /offline/);
    await send('Page.reload');
    await click('.pr-guide-tab');
    await visible('.pr-wait .pr-ready');
    assert.deepEqual((await running()).tabs, ['context-sweep'], 'polling resumes after a reload');
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await until('no breathing animation', () =>
      evaluate('getComputedStyle(' + el('.pr-phase') + ', "::before").animationName==="none"'),
    );
    const still = await running();
    assert.deepEqual([still.spinner, still.tabs, still.wait], ['none', [], []]);
  } finally {
    firstRead.resolve();
    firstStep.resolve();
  }
  await visible('.pr-guide .pr-step');
  await visible('.pr-guide .hljs-comment');
  await visible('.pr-guide code[data-language="javascript"] .hljs-title');
  await visible('.pr-guide code[data-language="sql"] .hljs-keyword');
  assert.equal(await evaluate(el('.pr-wait')), null);
  await until('analysis finished', () =>
    evaluate("!document.querySelector('.pr-tabs').classList.contains('sweeping')"),
  );
  assert.deepEqual(await evaluate(el('.pr-page') + '.getAnimations({subtree:true}).map((a) => a.animationName)'), []);
  assert.deepEqual(
    await evaluate(`(()=>{ const b = document.querySelector('.pr-head .button.primary');
      return [b.disabled, b.getAttribute('aria-busy'), b.textContent]; })()`),
    [false, 'false', 'Analyze again'],
  );
  assert.equal(await evaluate(el('.pr-guide') + '.getAnimations({subtree:true}).length'), 0);
  const guideColors = async () => {
    const colors = await evaluate(`(()=>{
      const keyword = document.querySelector('.pr-guide code[data-language="sql"] .hljs-keyword');
      const fn = document.querySelector('.pr-guide code[data-language="javascript"] .hljs-title');
      const code = getComputedStyle(keyword.closest('code'));
      const style = getComputedStyle(keyword);
      return { code: code.color, fn: getComputedStyle(fn).color, keyword: style.color,
        emphasis: Number(style.fontWeight) > Number(code.fontWeight) };
    })()`);
    assert.equal(new Set([colors.code, colors.fn, colors.keyword]).size, 3);
    assert.ok(colors.emphasis, 'guide keywords stand out even without color');
    return colors;
  };
  const lightGuide = await guideColors();
  await shot('guide');
  await evaluate(`document.querySelector('#reader-theme-options input[value="original"]').click()`);
  const darkGuide = await guideColors();
  assert.notEqual(lightGuide.keyword, darkGuide.keyword);
  assert.notEqual(lightGuide.fn, darkGuide.fn);
  await send('Emulation.setEmulatedMedia', { features: [] });
  assert.equal(turns[0].agent.model, 'demo-model');
  assert.equal(await evaluate(el('.pr-canvas') + '.hidden'), true);
  assert.equal(await evaluate(el('.pr-guide .pr-line code') + '.textContent'), 'save(text)');
  assert.equal(await evaluate(el('.pr-tests') + '.open'), false);
  await click('.pr-outline .pr-jump');
  assert.equal(await evaluate(el('.pr-reading > .pr-tests') + '?.tagName'), undefined, 'no top-level Tests section');
  await click('.pr-extra summary');
  await click('.pr-docs summary');
  await visible('.pr-docs code');
  assert.match(await evaluate(el('.pr-docs code') + '.textContent'), /Drafts survive/);
  assert.equal(
    await evaluate("getComputedStyle(document.querySelector('.pr-docs summary'),'::after').content"),
    '"Hide"',
  );
  await evaluate(el('.pr-docs') + '.scrollIntoView({block:"end"})');
  await shot('evidence');
  await click('.pr-docs summary');
  assert.equal(await evaluate(el('.pr-docs') + '.open'), false);
  await click('.pr-tests summary');
  await visible('.pr-tests .hljs-string');
  assert.match(await evaluate(el('.pr-topic > .pr-tests .pr-note') + '.textContent'), /reloads the document/);
  await evaluate(el('.pr-topic') + '.scrollIntoView({block:"start"})');
  await shot('tests-section');
  await click('.pr-tests .pr-full');
  await visible('.pr-diff .pr-selection');
  assert.match(await evaluate(el('.pr-diff .pr-selection') + '.textContent'), /reloadAfterEdit/);
  await click('.pr-guide-tab');
  await visible('.pr-tests .pr-hunk');
  await click('.pr-guide [data-new="2"]');
  await evaluate(
    el('.pr-guide [data-new="3"]') + ".dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))",
  );
  assert.equal(await evaluate("document.querySelectorAll('.pr-guide .pr-selection').length"), 2);
  await click('.pr-selection-tools button');
  await visible('.pr-excerpt');
  assert.match(await evaluate(el('.pr-excerpt') + '.textContent'), /save\(text\)/);
  await type('.pr-ask textarea', 'Why here?\nWhat happens next?');
  await click('.pr-ask button');
  await until('an inline reply', () =>
    evaluate("document.querySelector('.pr-messages').textContent.includes('The draft is saved.')"),
  );
  assert.equal(turns.length, 2);
  assert.match(turns[1].message.text, /new lines 2–3\n\nWhy here\?\nWhat happens next\?/);
  await click('.pr-chat .pr-flow button:last-child');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await click('.pr-diff-tab');
  const matchingFiles = () =>
    evaluate("Array.from(document.querySelectorAll('.pr-file-link:not([hidden]) strong'), node => node.textContent)");
  await type('.pr-files input', 'storage');
  assert.deepEqual(await matchingFiles(), ['storage.sql', 'docs/storage.md']);
  await type('.pr-files input', '.sql');
  assert.deepEqual(await matchingFiles(), ['storage.sql']);
});

test('an open pull request fits the window under the reload notice and under an error', async (t) => {
  const { app, base, open } = await pullFixture(t);
  await open();
  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await send('Page.navigate', { url: base + '/?token=' + app.identity.token + '#pulls/example/app/21' });
  await until('the pull request', () => evaluate("!!document.querySelector('.pr-page .pr-file')"));
  for (const layout of ['classic', 'reimagined']) {
    if (layout === 'reimagined') await evaluate("document.getElementById('layout-switch').click()");
    for (const [width, height] of [
      [1500, 900],
      [1500, 500],
      [1000, 500],
      [900, 1100],
      [900, 450],
      [700, 700],
    ])
      for (const [notice, problem] of [
        ['', ''],
        ['Mu was updated, and this page is too old to show everything. Reload this page.', ''],
        ['Mu was updated, and this page is too old to show everything. Reload this page.', 'GitHub did not answer.'],
      ]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        const measured = await evaluate(`(() => {
          const notice = document.getElementById('reload-notice');
          notice.textContent = ${JSON.stringify(notice)};
          notice.hidden = ${!notice};
          document.querySelector('.pr-error').textContent = ${JSON.stringify(problem)};
          scrollTo(0, 0);
          const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
          const error = rect('.pr-error').height;
          const above = rect('.topbar').height + rect('#reload-notice').height + error;
          const page = rect('.pr-page');
          const measured = {
            top: Math.round(page.top - above),
            below: Math.round(page.bottom - innerHeight),
            scrolls: document.documentElement.scrollHeight > innerHeight,
            height: Math.round(page.height + error),
          };
          scrollTo(0, document.documentElement.scrollHeight);
          const shown = rect('#reload-notice');
          return {
            ...measured,
            belowAtEnd: Math.round(rect('.pr-page').bottom - innerHeight),
            noticeInView: shown.top >= 0 && shown.bottom <= innerHeight,
          };
        })()`);
        const where = layout + ' ' + width + 'x' + height + ' ' + JSON.stringify({ notice, problem, measured });
        assert.equal(measured.top, 0, 'nothing overlaps the page: ' + where);
        assert.equal(measured.belowAtEnd, 0, 'the end of the page is in reach: ' + where);
        assert.equal(measured.noticeInView, true, 'the notice stays in view at the end of the page: ' + where);
        // A narrow window stacks the files above the diff. Where that needs more height, the document scrolls.
        if (width > 960 || height > 1000) {
          assert.equal(measured.below, 0, 'the page ends where the window ends: ' + where);
          assert.equal(measured.scrolls, false, where);
        } else assert.equal(measured.height, 840, where);
      }
  }
});
