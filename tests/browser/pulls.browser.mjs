import test from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, until } from './support.mjs';
import { pullFixture, fakeAnalysis, url } from '../pulls-fixture.mjs';

test('PR lenses in both layouts, imports, animated analysis and a question on a selected range', async (t) => {
  const { app, base, turns, user } = await pullFixture(t, { run: fakeAnalysis });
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
  assert.equal(await evaluate("document.querySelectorAll('.pr-file').length"), 3);
  assert.equal(await evaluate("document.querySelector('#pulls img, #pulls script')"), null);
  await click('[data-view="pulls"]');
  await visible('.pr-entry');
  await type('.pr-shelf input', url.replace('/21', '/22'));
  await click('.pr-shelf button');
  await until('the newly imported pull', () =>
    evaluate("location.hash==='#pulls/example/app/22' && !!document.querySelector('.pr-file')"),
  );
  await click('.pr-head .button');
  await evaluate("document.querySelector('.pr-start select').value='codex'");
  await type('.pr-start input', 'demo-model');
  await click('.pr-start button');
  await visible('.pr-guide .pr-step');
  assert.equal(turns[0].agent.model, 'demo-model');
  assert.equal(await evaluate(el('.pr-canvas') + '.hidden'), true);
  assert.equal(await evaluate(el('.pr-guide .pr-line code') + '.textContent'), 'save(text)');
  assert.equal(await evaluate(el('.pr-tests') + '.open'), false);
  await click('.pr-outline .pr-jump');
  await click('.pr-tests summary');
  await visible('.pr-tests .pr-hunk');
  await click('.pr-tests .pr-full');
  await visible('.pr-diff .pr-selection');
  assert.match(await evaluate(el('.pr-diff .pr-selection') + '.textContent'), /reloadAfterEdit/);
  await click('.pr-guide-tab');
  await visible('.pr-tests .pr-hunk');
  await click('.pr-guide [data-new="2"]');
  await evaluate(
    el('.pr-guide [data-new="3"]') + ".dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))",
  );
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
  await type('.pr-files input', 'storage');
  assert.equal(await evaluate("document.querySelectorAll('.pr-file-link:not([hidden])').length"), 1);
});
