// A check of choices in chat messages in a real browser: the user clicks a button with the mouse, the answer reaches
// the asker as the user's message, and the question shows the answer instead of its buttons; Reply in words puts a
// quote into the message box, where the user types and sends with Enter. Pointing at a choice or at Reply in words, or
// focusing one from the keyboard, tints the whole message in a color of its own, in a dark and a light theme. It starts a throwaway Mu app with a fake chat
// and drives headless Chrome over the DevTools protocol; `npm run test:browser` runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, messageTint, sleep, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;

test('the user answers a question by a click, or in words', async (t) => {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'choices-browser'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
    platform: 'darwin',
  });
  await app.start();
  t.after(async () => {
    app.runner.active.clear();
    await app.close();
  });
  app.runner.holdTurns = true;
  const url = `http://127.0.0.1:${port}`;
  const post = async (path, data) => {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: userHeaders(app),
      body: JSON.stringify(data),
    });
    const body = await response.json();
    assert.ok(response.ok, `${path}: ${JSON.stringify(body)}`);
    return body;
  };
  await post('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  await post('/api/agents', { id: 'worker', role: 'worker', adapter: 'manual', cwd: ROOT, task: '' });
  await post('/api/conversations', { kind: 'room', id: 'work', name: 'Work', from: 'lead', members: ['worker'] });
  const question = await post('/api/messages', {
    from: 'lead',
    conversationId: 'dm-lead',
    text: 'The review passed.\n\nMerge it now?',
    choices: ['Merge', 'Wait for CI'],
  });

  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  await browser.send('Page.enable', {}, sessionId);
  await browser.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  const evaluate = async (expression) => {
    const result = await browser.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  let shots = 0;
  const shot = async (name) => {
    if (!SHOTS) return;
    await sleep(300);
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SHOTS, `choices-${(shots += 1)}-${name}.png`), Buffer.from(data, 'base64'));
  };
  // The mouse of a real user, at the middle of the element that the selector finds.
  const click = async (selector) => {
    const point = await evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      element.scrollIntoView({ block: 'center' });
      const box = element.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    for (const type of ['mousePressed', 'mouseReleased'])
      await browser.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, sessionId);
  };
  const enter = async () => {
    const pressed = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...pressed, text: '\r' }, sessionId);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...pressed }, sessionId);
  };
  const block = (id) => `#messages [data-message="${id}"] .message-choices`;
  const labels = (id) =>
    evaluate(`[...document.querySelectorAll('${block(id)} button')].map((button) => button.textContent)`);

  await browser.send('Page.navigate', { url: `${url}/?token=${app.identity.token}#team-chat` }, sessionId);
  await until('the question offers its choices', async () => (await labels(question.id))?.length === 3);
  assert.deepEqual(await labels(question.id), ['Merge', 'Wait for CI', 'Reply in words']);
  await shot('question');

  // The pointer or the keyboard on a choice or on Reply in words tints the message, calmly and in a color of its own,
  // and moves nothing.
  const pointAt = async (selector) => {
    const point = await evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId);
  };
  const row = `#messages [data-message="${question.id}"]`;
  const tintCheck = async (theme) => {
    const plain = await messageTint(evaluate, row);
    assert.equal(plain.background, 'rgba(0, 0, 0, 0)', `${theme}: a message that nothing points at is not tinted`);
    let pointedBackground;
    const untinted = (tint) => tint.background === plain.background;
    for (const target of [
      `${block(question.id)} button:nth-child(1)`,
      `${block(question.id)} .choice-words`,
      `${row} button.message-context`,
    ]) {
      await pointAt(target);
      const pointed = await until(`${theme}: the pointer on ${target} tints the message`, async () => {
        const tint = await messageTint(evaluate, row);
        return !untinted(tint) && tint;
      });
      assert.deepEqual(pointed.box, plain.box, `${theme}: the tint moves nothing`);
      pointedBackground ??= pointed.background;
      assert.equal(pointed.background, pointedBackground, `${theme}: one tint for every control`);
      await shot(`${theme}-pointed`);
      await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, sessionId);
      await until(`${theme}: the tint goes with the pointer`, async () => untinted(await messageTint(evaluate, row)));
    }
    // The keyboard: Tab puts the page into the keyboard's mode, which makes :focus-visible match.
    const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 };
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...tab }, sessionId);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...tab }, sessionId);
    for (const target of [
      `${block(question.id)} button:nth-child(1)`,
      `${block(question.id)} .choice-words`,
      `${row} button.message-context`,
    ]) {
      await evaluate(`document.querySelector(${JSON.stringify(target)}).focus()`);
      assert.equal(await evaluate(`document.activeElement.matches(':focus-visible')`), true);
      const focused = await until(`${theme}: focus on ${target} tints the message`, async () => {
        const tint = await messageTint(evaluate, row);
        return !untinted(tint) && tint;
      });
      assert.deepEqual(focused.box, plain.box, `${theme}: the focus tint moves nothing`);
    }
    await evaluate(`document.activeElement.blur()`);
    await until(`${theme}: the tint goes with the focus`, async () => untinted(await messageTint(evaluate, row)));
    // Its own color, which wins over the highlight of a new or revealed message while a control is pointed at or
    // focused, and gives it back afterwards.
    for (const state of ['new', 'revealed']) {
      await evaluate(`document.querySelector(${JSON.stringify(row)}).classList.add(${JSON.stringify(state)})`);
      const lit = await messageTint(evaluate, row);
      assert.notEqual(lit.background, plain.background, `${theme}: a ${state} message is highlighted`);
      assert.notEqual(lit.background, pointedBackground, `${theme}: the ${state} highlight is not the tint`);
      await pointAt(`${block(question.id)} button:nth-child(1)`);
      const over = await until(`${theme}: the pointer tints a ${state} message`, async () => {
        const tint = await messageTint(evaluate, row);
        return tint.background === pointedBackground && tint;
      });
      assert.deepEqual(over.box, plain.box, `${theme}: the tint of a ${state} message moves nothing`);
      await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, sessionId);
      await until(`${theme}: the ${state} highlight comes back`, async () => {
        const tint = await messageTint(evaluate, row);
        return tint.background === lit.background;
      });
      await evaluate(`document.querySelector(${JSON.stringify(`${row} button.message-context`)}).focus()`);
      await until(
        `${theme}: focus on the icon tints a ${state} message`,
        async () => (await messageTint(evaluate, row)).background === pointedBackground,
      );
      await evaluate(`document.activeElement.blur()`);
      await until(`${theme}: the ${state} highlight comes back after the focus`, async () => {
        const tint = await messageTint(evaluate, row);
        return tint.background === lit.background;
      });
      await evaluate(`document.querySelector(${JSON.stringify(row)}).classList.remove(${JSON.stringify(state)})`);
    }
  };
  await tintCheck('original');
  await evaluate(`localStorage.setItem('mu-theme', 'seed-2533678612')`);
  await browser.send('Page.reload', {}, sessionId);
  await until(
    'the question offers its choices in the light theme',
    async () => (await labels(question.id))?.length === 3,
  );
  assert.equal(await evaluate(`document.documentElement.dataset.theme`), 'seed-2533678612');
  await tintCheck('light');
  await evaluate(`localStorage.removeItem('mu-theme')`);
  await browser.send('Page.reload', {}, sessionId);
  await until('the question offers its choices again', async () => (await labels(question.id))?.length === 3);

  await click(`${block(question.id)} button:nth-child(2)`);
  await until('the answer is in the chat', () => app.store.answerTo(app.store.message(question.id)));
  const answer = app.store.answerTo(app.store.message(question.id));
  assert.equal(answer.from, 'user');
  assert.equal(answer.choice, 'Wait for CI');
  assert.equal(answer.text, `> Re: \`#${question.id}\` Merge it now?\n\nWait for CI`);
  assert.deepEqual(
    app.store.inbox('lead').map((message) => message.id),
    [answer.id],
    'the answer starts a turn of the asker',
  );
  await until(
    'the question shows the answer instead of its buttons',
    async () =>
      (await evaluate(`document.querySelector('${block(question.id)}.answered')?.textContent`)) ===
      `You choseWait for CI#${answer.id}`,
  );
  assert.deepEqual(await labels(question.id), []);
  await until('the answer shows as the user message', () =>
    evaluate(`Boolean(document.querySelector('#messages [data-message="${answer.id}"]'))`),
  );
  assert.equal(
    await evaluate(`document.querySelector('${block(question.id)}.answered')?.textContent`),
    `You choseWait for CI#${answer.id}`,
  );
  assert.equal(
    await evaluate(`document.querySelector('${block(question.id)} a.message-ref')?.getAttribute('aria-label')`),
    `Show message ${answer.id}`,
  );
  await shot('answered');

  // A question in a room, answered in words.
  const roomQuestion = await post('/api/messages', {
    from: 'worker',
    conversationId: 'work',
    text: 'Which branch should I rebase on?',
    choices: ['main', 'release'],
  });
  await evaluate(`document.querySelector('[data-conversation="work"]').click()`);
  await until('the room question offers its choices', async () => (await labels(roomQuestion.id))?.length === 3);
  await click(`${block(roomQuestion.id)} .choice-words`);
  assert.equal(await evaluate(`document.activeElement.id`), 'message-input');
  assert.equal(await evaluate(`document.activeElement.value`), `@worker\n\n> Re: \`#${roomQuestion.id}\`\n\n`);
  await browser.send('Input.insertText', { text: 'Neither: rebase on the hotfix branch.' }, sessionId);
  await shot('in-words');
  await enter();
  const reply = await until('the reply in words is in the chat', () =>
    app.store.messages(300, 'work').find((message) => message.from === 'user'),
  );
  assert.equal(reply.text, `@worker\n\n> Re: \`#${roomQuestion.id}\`\n\nNeither: rebase on the hotfix branch.`);
  assert.equal(reply.answers, roomQuestion.id, 'a quote links the written reply to its question');
  assert.equal(reply.choice, undefined, 'a written reply has no button label');
  assert.deepEqual(
    app.store.inbox('worker').map((message) => message.id),
    [reply.id],
  );
  await until('the reply is shown', () =>
    evaluate(`Boolean(document.querySelector('#messages [data-message="${reply.id}"]'))`),
  );
  assert.equal(
    await evaluate(`document.querySelector('${block(roomQuestion.id)}.answered')?.textContent`),
    `You replied#${reply.id}`,
  );
  assert.equal(
    await evaluate(`document.querySelector('${block(roomQuestion.id)} a.message-ref')?.getAttribute('aria-label')`),
    `Show message ${reply.id}`,
  );
  assert.deepEqual(await labels(roomQuestion.id), [], 'words close the buttons');
  await shot('replied');
});
