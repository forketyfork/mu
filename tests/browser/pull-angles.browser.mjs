import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startBrowser, until } from './support.mjs';
import { pullFixture, sampleSteps } from '../pulls-fixture.mjs';

test('PR architecture plays inside the visual sandbox and other views lead back to their evidence', async (t) => {
  const { app, base, user, open } = await pullFixture(t, {
    run: async ({ cli, turn }) => {
      if (turn > 1) return;
      for (const step of await sampleSteps()) {
        if (step.kind === 'architecture') {
          step.scene.steps[0].caption = 'An inert label ~~~ <img src=x>';
          step.scene.nodes.push(
            { id: 'backup', at: [5, 0], label: 'Backup' },
            { id: 'archive', at: [8, 0], label: 'Archive' },
          );
          step.scene.links.push({ from: 'store', to: 'backup' }, { from: 'backup', to: 'archive' });
        }
        await cli('step', '--json', JSON.stringify(step));
      }
    },
  });
  const { snapshot } = await open();
  const launch = await user('/api/pulls/analyze', { snapshot, adapter: 'codex' });
  assert.equal(launch.status, 201);
  await until('complete analysis', async () => (await user('/api/pulls/runs/' + launch.body.id)).body.complete);
  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const frames = [];
  browser.on((message) => {
    if (message.method === 'Target.attachedToTarget' && message.params.targetInfo.type === 'iframe')
      frames.push(message.params.sessionId);
  });
  const send = (method, params) => browser.send(method, params, sessionId);
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const evaluate = async (expression, session = sessionId) => {
    const result = await browser.send('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.SHOTS, 'pull-' + name + '.png'), Buffer.from(data, 'base64'));
  };
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  await send('Page.navigate', { url: base + '/?token=' + app.identity.token + '#pulls/example/app/21' });
  await until('guide', () => evaluate("!!document.querySelector('.pr-guide .pr-step')"));
  assert.deepEqual(
    await evaluate(
      "[...document.querySelectorAll('.pr-tabs .pr-tab')].map((tab) => tab.textContent.replace(/ · .*/, ''))",
    ),
    ['Context', 'Guide', 'Architecture', 'Scenarios', 'Checks', 'Full diff'],
  );
  assert.equal(await evaluate("document.querySelector('.pr-context-tab').getAttribute('aria-pressed')"), 'true');
  await until('opaque context frame', () => frames.length === 1);
  const insideContext = (expression) => evaluate(expression, frames[0]);
  await until('context diagram', () => insideContext("!!document.querySelector('.scene-picture')"));
  assert.equal(await insideContext('window.origin'), 'null');
  assert.match(await evaluate("document.querySelector('.pr-angle-context').innerText"), /Draft storage is a small/);
  await shot('context');
  await click('.pr-architecture-tab');
  await until('opaque scene frame', () => frames.length === 2);
  const inside = (expression) => evaluate(expression, frames[1]);
  await until('animated diagram', () => inside("!!document.querySelector('.scene-picture')"));
  assert.equal(await evaluate("document.querySelector('.pr-scene').getAttribute('sandbox')"), 'allow-scripts');
  assert.equal(await inside('window.origin'), 'null');
  assert.equal(await inside("document.querySelector('.scene-caption').textContent"), 'An inert label ~~~ <img src=x>');
  assert.equal(await inside("!!document.querySelector('img')"), false);
  const checkFit = async () => {
    const bounds = await inside(`(()=>{
      const stage=document.querySelector('.scene-stage').getBoundingClientRect();
      return [...document.querySelectorAll('.scene-node[data-part]')].map(node=>{
        const box=node.getBoundingClientRect();
        return box.width>0 && box.left>=Math.max(stage.left,0) && box.right<=Math.min(stage.right,innerWidth) && box.top>=0 && box.bottom<=innerHeight;
      });
    })()`);
    assert.deepEqual(bounds, [true, true, true, true], 'all nodes fit inside the frame and stage');
  };
  await checkFit();
  await inside("document.querySelectorAll('.scene-jump')[1].click()");
  await until('the draft moves along the link', () => inside("!!document.querySelector('.scene-message')"));
  await shot('architecture');
  await click('.pr-scenario-tab');
  assert.match(await evaluate("document.querySelector('.pr-pair').innerText"), /disappears.*saved paragraph/s);
  await shot('scenarios');
  await click('.pr-angle-scenario .pr-flow:last-child button');
  assert.equal(await evaluate('document.activeElement.dataset.step'), 'save');
  await click('.pr-check-tab');
  await shot('checks');
  await click('.pr-test-link');
  assert.match(await evaluate("document.querySelector('.pr-diff .pr-selection').textContent"), /reloadAfterEdit/);
  await click('.pr-architecture-tab');
  assert.equal(await inside("document.querySelector('.scene-progress').textContent"), 'Step 2 of 3');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await until('narrow architecture frame', () => inside('innerWidth<500'));
  await checkFit();
  for (const tab of ['architecture', 'scenario', 'check']) {
    await click('.pr-' + tab + '-tab');
    assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
  }
});
