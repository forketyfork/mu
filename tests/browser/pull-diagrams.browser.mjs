import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startBrowser, until } from './support.mjs';
import { pullFixture, sampleSteps } from '../pulls-fixture.mjs';

const fence = (source) => '```mermaid\n' + source + '\n```';
const architecture = fence(
  [
    'flowchart LR',
    '  classDef changed stroke:#e11d48,stroke-width:3px',
    '  classDef same stroke:#64748b,stroke-dasharray:4',
    '  Editor[Editor]:::changed -->|saves| Store[(Draft storage)]:::changed',
    '  Editor -.->|before: memory only| Memory[Memory]:::same',
  ].join('\n'),
);

test('a Mermaid diagram in the text of a PR analysis is drawn in the sandbox, sized to its picture, with a clear error for one that Mermaid cannot read', async (t) => {
  const { app, base, user, open } = await pullFixture(t, {
    run: async ({ cli, turn }) => {
      if (turn > 1) return;
      for (const step of await sampleSteps()) {
        if (step.kind === 'architecture') step.why = 'Storage owns the durable copy.\n' + architecture;
        if (step.kind === 'scenario') step.after = 'The editor reopens.\n' + fence('flowchart LR\n  A -->');
        if (step.id === 'save') step.why = 'Each edit writes the draft.\n' + architecture;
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
  // The value of an expression in every frame that has produced one, for a frame is known only by what it shows.
  const inFrames = async (expression) => {
    const values = [];
    for (const session of frames) {
      try {
        values.push(await evaluate(expression, session));
      } catch {
        values.push(null);
      }
    }
    return values;
  };
  // Every diagram that is on the screen has a frame as tall as its picture.
  const fitted = (what) =>
    until(what, async () => {
      const heights = (values) => values.filter((height) => height > 0).sort((x, y) => x - y);
      const pages = heights(
        await evaluate("[...document.querySelectorAll('.pr-diagram')].map((f) => f.getBoundingClientRect().height)"),
      );
      const pictures = heights(
        await inFrames(
          "document.documentElement.clientWidth > 0 && document.documentElement.classList.contains('fit-diagram') ? document.getElementById('document').getBoundingClientRect().height : 0",
        ),
      );
      return (
        pages.length > 0 && pages.length === pictures.length && pages.every((h, i) => Math.abs(h - pictures[i]) <= 2)
      );
    });
  const shot = async (name) => {
    if (!process.env.SHOTS) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(process.env.SHOTS, 'pull-' + name + '.png'), Buffer.from(data, 'base64'));
  };
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  await send('Page.navigate', { url: base + '/?token=' + app.identity.token + '#pulls/example/app/21' });
  await until('guide', () => evaluate("!!document.querySelector('.pr-guide .pr-step')"));

  // The guide is hidden while the context shows. Its frame has no width yet, and Mermaid waits to draw.
  assert.equal(await evaluate("document.querySelector('.pr-guide').hidden"), true);
  const hidden = await evaluate('document.querySelector(\'.pr-step[data-step="save"] .pr-diagram\').clientWidth');
  assert.equal(hidden, 0);
  await click('.pr-guide-tab');
  await until('the guide diagram', async () =>
    (await inFrames("!!document.querySelector('.visual-mermaid svg')")).includes(true),
  );
  const guideFrame = 'document.querySelector(\'.pr-step[data-step="save"] .pr-diagram\')';
  await until('the frame fits the guide diagram', async () => {
    const [frameHeight, pictureHeight] = [
      await evaluate(`${guideFrame}.getBoundingClientRect().height`),
      Math.max(...(await inFrames("document.getElementById('document')?.getBoundingClientRect().height ?? 0"))),
    ];
    return frameHeight > 100 && Math.abs(frameHeight - pictureHeight) <= 2;
  });
  await fitted('the guide frames to fit');
  await shot('guide-diagram');

  await click('.pr-architecture-tab');
  const insideArchitecture = "document.querySelector('.pr-angle-architecture .pr-diagram')";
  await until('the architecture diagram', async () => {
    const drawn = await inFrames(
      "document.querySelector('.visual-mermaid svg')?.textContent.includes('Draft storage') ?? false",
    );
    return drawn.filter(Boolean).length >= 2;
  });
  await fitted('the architecture frames to fit');
  assert.equal(await evaluate(`${insideArchitecture}.getAttribute('sandbox')`), 'allow-scripts');
  assert.ok((await evaluate(`${insideArchitecture}.getBoundingClientRect().height`)) > 100);
  assert.ok((await inFrames('window.origin')).every((origin) => origin === 'null'));
  assert.match(
    await evaluate("document.querySelector('.pr-angle-architecture').innerText"),
    /Storage owns the durable copy\./,
  );
  assert.doesNotMatch(
    await evaluate("document.querySelector('.pr-angle-architecture').innerText"),
    /flowchart|mermaid/,
  );
  await shot('architecture-diagram');

  await click('.pr-scenario-tab');
  await until('the error in place of the diagram', async () =>
    (await inFrames("document.querySelector('.visual-block-error[role=alert]')?.textContent ?? ''")).some((text) =>
      /could not be drawn/.test(text),
    ),
  );
  await fitted('the error frame to fit');
  assert.ok(
    (await evaluate("document.querySelector('.pr-angle-scenario .pr-diagram').getBoundingClientRect().height")) > 40,
  );
  assert.match(await evaluate("document.querySelector('.pr-angle-scenario').innerText"), /The editor reopens\./);
  await shot('diagram-error');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  for (const tab of ['architecture', 'scenario', 'guide']) {
    await click('.pr-' + tab + '-tab');
    assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'), tab + ' fits a narrow screen');
  }
});
