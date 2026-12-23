// What JSDOM cannot show about the pages of the dashboard: how wide each one is, which element scrolls, and how the
// cards of the Visuals page flow. It starts a throwaway Mu app with a fake chat and drives headless Chrome. The
// screenshots go to the directory in SHOTS, when it is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp, ROOT } from '../../src/server.mjs';
import { offlinePricing } from '../offline-pricing.mjs';
import { userHeaders } from '../identity-fixture.mjs';
import { freePort, shortTempDir, temporaryMuHome } from '../isolation.mjs';
import { FakeChat, sleep, startBrowser, until } from './support.mjs';

const SHOTS = process.env.SHOTS;
const PAGES = { workspace: '', 'brag-doc': '#brag-doc', evals: '#evals', visuals: '#visuals' };

// An app with two tasks that each have visuals, a task without any open task for a third author's visual, and enough
// visuals that the list is longer than the window.
async function seeded(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'pages-layout'),
    ircPort: await freePort(),
    pricing: offlinePricing(),
    chatFactory: (options) => new FakeChat(options),
    platform: 'darwin',
  });
  await app.start();
  t.after(() => app.close());
  const url = `http://127.0.0.1:${port}`;
  const as = (headers) => async (method, path, data) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const user = as(userHeaders(app));
  const asAgent = (id) => as({ 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue(id)}` });
  const created = async (path, body) => {
    const response = await user('POST', path, body);
    assert.equal(response.status, 201, JSON.stringify(response));
    return response.body;
  };
  await created('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  const authors = [
    ['worker', 'work', 'Plan the storage migration'],
    ['writer', 'docs', 'Write the operator handbook for the evening shift'],
    ['drifter', 'loose', null],
  ];
  const tasks = new Map();
  for (const [agent, room, title] of authors) {
    await created('/api/conversations', { kind: 'room', id: room, name: room, from: 'lead', members: [] });
    await created('/api/agents', {
      id: agent,
      role: 'worker',
      adapter: 'claude',
      cwd: ROOT,
      task: '',
      conversationId: room,
      from: 'lead',
    });
    app.store.updateAgent(agent, { status: 'stopped' });
    if (title)
      tasks.set(agent, await created('/api/tasks', { title, conversationId: room, agentIds: [agent], from: 'lead' }));
  }
  const visuals = [];
  for (let index = 0; index < 12; index += 1) {
    const [agent] = authors[index % authors.length];
    const title = index === 1 ? 'Cutover checklist and rollback steps for the staging environment' : `Visual ${index}`;
    const response = await asAgent(agent)('POST', '/api/visuals', { source: `# ${title}\n\n## One\n\nText\n` });
    assert.equal(response.status, 201, JSON.stringify(response));
    visuals.push({ ...response.body, agent, title });
    await sleep(15);
  }
  return { app, url, tasks, visuals };
}

async function openedDashboard(t, { app, url }) {
  const browser = await startBrowser(t);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  await browser.send('Page.enable', {}, sessionId);
  const evaluate = async (expression) => {
    const result = await browser.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const viewport = (width, height) =>
    browser.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
  const shot = async (name) => {
    if (!SHOTS) return;
    await sleep(300);
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SHOTS, `pages-layout-${name}.png`), Buffer.from(data, 'base64'));
  };
  await viewport(1500, 600);
  await browser.send('Page.navigate', { url: `${url}/?token=${app.identity.token}` }, sessionId);
  await until('the dashboard', () =>
    evaluate(`document.readyState === 'complete' && !!document.querySelector('.rail-link')`),
  );
  // Opens a page by its address, and waits until its pane is the one that shows.
  const open = async (page) => {
    await evaluate(`location.hash = ${JSON.stringify(PAGES[page])}`);
    const pane = page === 'workspace' ? 'workspace' : page;
    await until(`the ${page} page`, () => evaluate(`!document.getElementById('${pane}').hidden`));
    await sleep(500);
  };
  const send = (method, params = {}) => browser.send(method, params, sessionId);
  return { evaluate, viewport, shot, open, send };
}

// The box of the page that shows, against the box of the content area, and the elements below it that scroll on
// their own: the page must scroll with the document, so that its scrollbar is the window's.
const MEASURE = `(() => {
  const area = document.querySelector('.workspace-shell').getBoundingClientRect();
  const pane = [...document.querySelectorAll('.workspace-content > *')].find((element) => !element.hidden);
  const box = pane.getBoundingClientRect();
  const scrollers = [...document.querySelectorAll('.workspace-content *')]
    .filter((element) => /auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1)
    .map((element) => element.id || element.className);
  return {
    pane: pane.id,
    left: Math.round(box.left - area.left),
    right: Math.round(area.right - box.right),
    documentScrolls: document.documentElement.scrollHeight > innerHeight,
    scrollers,
  };
})()`;

test('every page fills the content area and scrolls with the document', async (t) => {
  const seed = await seeded(t);
  const { evaluate, viewport, shot, open } = await openedDashboard(t, seed);
  for (const [width, height] of [
    [1500, 500],
    [700, 500],
  ])
    for (const page of Object.keys(PAGES)) {
      await viewport(width, height);
      await open(page);
      const measured = await evaluate(MEASURE);
      const where = `${page} at ${width}: ${JSON.stringify(measured)}`;
      assert.equal(measured.left, 0, where);
      assert.equal(measured.right, 0, where);
      assert.deepEqual(measured.scrollers, [], where);
      if (page !== 'brag-doc') assert.equal(measured.documentScrolls, true, where);
      await shot(`${page}-${width}`);
    }
});

test('visuals are cards in the columns of the task cards, each with its task inside', async (t) => {
  const seed = await seeded(t);
  const { evaluate, viewport, shot, open } = await openedDashboard(t, seed);
  await open('visuals');
  const cards = `[...document.querySelectorAll('#visuals-list .visual-card')].map((card) => {
    const box = card.getBoundingClientRect();
    return {
      id: card.dataset.visual,
      tag: card.tagName,
      left: Math.round(box.left),
      top: Math.round(box.top),
      task: card.querySelector('.task-ref')?.textContent ?? null,
      taskInsideLink: Boolean(card.querySelector('a a')),
    };
  })`;
  const wide = await evaluate(cards);
  assert.equal(wide.length, 12);
  assert.equal(await evaluate(`document.querySelectorAll('#visuals-list .visuals-group').length`), 0, 'not grouped');
  assert.equal(new Set(wide.map((card) => card.left)).size, 3, JSON.stringify(wide));
  assert.equal(
    await evaluate(`getComputedStyle(document.getElementById('task-list')).columnCount`),
    await evaluate(`getComputedStyle(document.getElementById('visuals-list')).columnCount`),
  );
  const byVisual = new Map(seed.visuals.map((visual) => [visual.id, visual]));
  for (const card of wide) {
    const visual = byVisual.get(card.id);
    assert.equal(card.task, seed.tasks.get(visual.agent)?.title ?? null, JSON.stringify(card));
    assert.equal(card.taskInsideLink, false, 'no link inside a link');
  }
  assert.ok(
    wide.some((card) => card.task === null),
    'a visual without a task shows no reference',
  );
  await shot('visuals-cards-1500');

  // The blank end of the task row belongs to the card, which opens its visual; only the task's own link goes elsewhere.
  const hit = await evaluate(`(() => {
    const card = [...document.querySelectorAll('.visual-card')].find((item) => item.querySelector('.task-ref'));
    card.scrollIntoView({ block: 'center' });
    const row = card.querySelector('.visual-card-task').getBoundingClientRect();
    const end = document.elementFromPoint(card.getBoundingClientRect().right - 40, row.top + row.height / 2);
    return { onCardLink: Boolean(end?.closest('.visual-card-link')), found: end?.className };
  })()`);
  assert.equal(hit.onCardLink, true, JSON.stringify(hit));

  // The archive button lies above the card's stretched link, so a click on it archives and does not open the visual.
  const archiving = await evaluate(`(() => {
    const card = document.querySelector('.visual-card');
    const button = card.querySelector('.visual-card-archive');
    button.scrollIntoView({ block: 'center' });
    const box = button.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { id: card.dataset.visual, onButton: top === button };
  })()`);
  assert.equal(archiving.onButton, true, 'the button takes the click, not the link of the card');
  const listed = (id) => evaluate(`Boolean(document.querySelector('[data-visual="${id}"]'))`);
  await evaluate(`document.querySelector('[data-visual="${archiving.id}"] .visual-card-archive').click()`);
  await until('the card to leave the list', async () => !(await listed(archiving.id)));
  assert.equal(await evaluate(`location.hash`), '#visuals', 'archiving does not open the visual');
  await evaluate(`document.getElementById('visuals-archive-toggle').click()`);
  await until('the archived card', () => listed(archiving.id));
  await shot('visuals-archived-1500');
  await evaluate(`document.querySelector('[data-visual="${archiving.id}"] .visual-card-archive').click()`);
  await evaluate(`document.getElementById('visuals-archive-toggle')?.click()`);
  await until('the restored card', async () =>
    evaluate(`!document.querySelector('[data-visual="${archiving.id}"]')?.classList.contains('archived')`),
  );

  // The task link goes to the task, not to the visual that holds it.
  const withTask = wide.find((card) => card.task);
  await evaluate(`document.querySelector('[data-visual="${withTask.id}"] .task-ref').click()`);
  await until('the task on the overview', () => evaluate(`!document.getElementById('workspace').hidden`));
  await open('visuals');
  // The card itself opens the visual.
  await evaluate(`document.querySelector('[data-visual="${withTask.id}"] .visual-card-link').click()`);
  await until('the viewer', () => evaluate(`!document.getElementById('visual-viewer').hidden`));
  assert.equal(await evaluate(`location.hash`), `#visuals/${withTask.id}`);

  await viewport(500, 700);
  await open('visuals');
  await evaluate(`document.getElementById('visual-back')?.click()`);
  await until('the list', () => evaluate(`!document.getElementById('visuals-index').hidden`));
  const narrow = await evaluate(cards);
  assert.equal(new Set(narrow.map((card) => card.left)).size, 1, JSON.stringify(narrow));
  await shot('visuals-cards-500');
});

test('the top bar fits the window at every width, and its controls stay in reach', async (t) => {
  const seed = await seeded(t);
  // One agent to pause and ten paused, so that the bar shows Pause all and Continue with a count of two digits. None gets
  // a message, so none runs a turn.
  const held = Array.from({ length: 10 }, (_, index) => `held-${index}`);
  for (const id of ['runner', ...held])
    seed.app.store.createAgent({ id, role: 'worker', adapter: 'claude', cwd: ROOT, task: '' });
  for (const id of held) seed.app.store.updateAgent(id, { paused: { at: new Date().toISOString(), by: 'user' } });
  const { evaluate, viewport, shot, open } = await openedDashboard(t, seed);
  const bar = `(() => {
    const bar = document.querySelector('.topbar');
    const box = (selector) => {
      const element = document.querySelector(selector);
      const rect = element.getBoundingClientRect();
      return { shown: rect.width > 0, inside: rect.left >= 0 && rect.right <= innerWidth };
    };
    return {
      barOverflow: bar.scrollWidth - bar.clientWidth,
      // The breadcrumb gives way to the controls only as far as it can shrink; beyond that it would slide under them.
      crumbOverlap: (() => {
        const shown = (selector) =>
          [...document.querySelectorAll(selector)].map((element) => element.getBoundingClientRect()).filter((rect) => rect.width > 0);
        const crumbRight = Math.max(...shown('.breadcrumb > *').map((rect) => rect.right));
        const controlsLeft = Math.min(...shown('.topbar-right > *').map((rect) => rect.left));
        return Math.max(0, Math.round(crumbRight - controlsLeft));
      })(),
      // clientWidth leaves out a classic scrollbar, which innerWidth counts, so this is 0 with either kind of scrollbar.
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      label: (() => {
        const label = document.getElementById('view-label');
        return getComputedStyle(label).display === 'none' || label.scrollWidth <= label.clientWidth;
      })(),
      newAgent: box('#new-agent'),
      pauseAll: box('#pause-all'),
      continueAll: box('#continue-all'),
      continueCount: box('#continue-count').shown,
      layout: box('#layout-switch'),
      archived: box('.archive-toggle'),
      connection: box('#connection-badge'),
      connectionText: document.getElementById('connection-label').textContent,
      newAgentName: document.getElementById('new-agent').getAttribute('aria-label'),
    };
  })()`;
  for (const width of [
    1500, 1440, 1439, 1300, 1200, 1100, 900, 760, 701, 700, 680, 650, 600, 540, 500, 480, 470, 420, 390, 360,
  ])
    for (const page of ['workspace', 'evals', 'visuals']) {
      await viewport(width, 700);
      await open(page);
      const measured = await evaluate(bar);
      const where = `${page} at ${width}: ${JSON.stringify(measured)}`;
      assert.equal(measured.barOverflow, 0, where);
      assert.equal(measured.crumbOverlap, 0, `the controls do not cover the breadcrumb: ${where}`);
      assert.equal(measured.pageOverflow, 0, where);
      assert.equal(measured.label, true, `the page name is whole or gone, never clipped: ${where}`);
      for (const control of ['newAgent', 'pauseAll', 'continueAll', 'archived', 'connection', 'layout'])
        assert.deepEqual(measured[control], { shown: true, inside: true }, `${control}: ${where}`);
      assert.equal(measured.continueCount, width > 880, `the count shows where it has room: ${where}`);
      assert.equal(measured.connectionText, 'Connected locally', where);
      if (page === 'evals' && [700, 390].includes(width)) await shot(`topbar-${width}`);
    }
  assert.equal(await evaluate(`document.getElementById('new-agent').getAttribute('aria-label')`), 'New agent');
});

test('Reimagined remembers the switch and keeps the conversation, index and task in reach', async (t) => {
  const seed = await seeded(t);
  const { evaluate, viewport, shot, send } = await openedDashboard(t, seed);
  const visible = (selector) =>
    evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`);
  const click = async (selector) => {
    const { x, y } = await until(`the centre of ${selector} to take a click`, () =>
      evaluate(`(() => {
      const control=document.querySelector(${JSON.stringify(selector)});
      if (!control?.getClientRects().length) return false;
      control.scrollIntoView({block:'nearest'});
      const box=control.getBoundingClientRect();
      const x=box.x+box.width/2, y=box.y+box.height/2;
      return control.contains(document.elementFromPoint(x,y)) && {x,y};
    })()`),
    );
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };
  const type = (text) => send('Input.insertText', { text });
  await viewport(1440, 900);
  await until('a live workspace', () => visible('.task-card'));
  assert.equal(await visible('.daybreak'), false);
  await click('#layout-switch');
  await until('the new layout', () => visible('.daybreak'));
  await evaluate('window.beforeReload = true');
  await send('Page.reload');
  await until('the saved layout after reload', () =>
    evaluate(`!window.beforeReload && !!document.querySelector('#side-chats [data-conversation="work"]')`),
  );
  await click('[data-desk="team"]');
  assert.equal(await visible('.task-card'), false);
  assert.equal(await visible('.team-section'), true);
  await click('[data-desk="all"]');
  await shot('today');
  const posted = await fetch(`${seed.url}/api/messages`, {
    method: 'POST',
    headers: userHeaders(seed.app),
    body: JSON.stringify({ from: 'lead', conversationId: 'work', text: 'Check the migration notes.' }),
  });
  assert.equal(posted.status, 201);
  await until('an unread shortcut', () => visible('#day-unread:enabled'));
  await click('#day-unread');
  await until('the loaded message', () => visible('#messages .message'));
  await click('#message-input');
  await type('My first line\nMy second line');
  await click('#index-search');
  await type('migration');
  await click('.index-entry');
  await until('the jump highlights the original', () => visible('#messages .revealed'));
  const box = await evaluate(`(() => {
    const rect=id=>document.getElementById(id).getBoundingClientRect();
    return {fit:rect('messages').right <= rect('chat-index').left, bottom:Math.round(rect('message-form').bottom) === innerHeight, scroll: document.documentElement.scrollHeight > innerHeight};
  })()`);
  assert.deepEqual(box, { fit: true, bottom: true, scroll: false });
  await shot('index');
  await click('#index-toggle');
  assert.equal(await visible('#chat-index'), false);
  await click('#jump-trigger');
  await type('Plan the storage');
  await click('.jump-option');
  await until('the task', () => visible('.task-card.revealed'));
  await click('#side-chats [data-conversation="work"]');
  await click('#layout-switch');
  assert.equal(await visible('#conversation-browser'), true);
  assert.equal(await visible('#jump-trigger'), false);
  assert.equal(await evaluate("document.getElementById('message-input').value"), 'My first line\nMy second line');
  await viewport(900, 700);
  await click('#layout-switch');
  await until('the narrow layout', () => visible('.reimagined #conversation-browser > summary'));
  await click('#conversation-browser summary');
  await click('#conversation-browser[open] [data-conversation="dm-lead"]');
  await until('the lead chat at a narrow width', () =>
    evaluate("document.getElementById('chat-title').textContent === 'lead'"),
  );
});

test('the work samples of Model evals are framed like the other panels', async (t) => {
  const seed = await seeded(t);
  const { evaluate, open } = await openedDashboard(t, seed);
  await open('evals');
  const frame = await evaluate(`(() => {
    const fieldset = getComputedStyle(document.querySelector('#eval-form fieldset'));
    const panel = document.createElement('div');
    panel.style.border = '1px solid var(--line)';
    document.body.append(panel);
    const line = getComputedStyle(panel).borderTopColor;
    panel.remove();
    return { color: fieldset.borderTopColor, line, style: fieldset.borderTopStyle };
  })()`);
  assert.equal(frame.style, 'solid');
  assert.equal(frame.color, frame.line, JSON.stringify(frame));
});

test('the chat and the visual viewer fill exactly the height under the header and the reload notice', async (t) => {
  const seed = await seeded(t);
  const { evaluate, viewport, shot } = await openedDashboard(t, seed);
  const where = `(() => {
    const pane = [...document.querySelectorAll('.workspace-content > *')].find((element) => !element.hidden);
    const header = document.querySelector('.topbar').getBoundingClientRect();
    const notice = document.getElementById('reload-notice').getBoundingClientRect();
    return {
      pane: pane.id,
      header: Math.round(header.height),
      notice: Math.round(notice.height),
      top: Math.round(pane.getBoundingClientRect().top - header.bottom - notice.height),
      strip: Math.round(innerHeight - pane.getBoundingClientRect().bottom),
      pageScrolls: document.documentElement.scrollHeight > innerHeight,
    };
  })()`;
  const viewable = seed.visuals[0].id;
  for (const width of [1500, 1100, 880, 700, 600, 500, 390])
    for (const [name, hash, shown] of [
      ['chat', '#team-chat', 'team-chat'],
      ['viewer', `#visuals/${viewable}`, 'visuals'],
    ]) {
      await viewport(width, 800);
      await evaluate(`location.hash = ${JSON.stringify(hash)}`);
      await until(`the ${name}`, () =>
        evaluate(
          `!document.getElementById('${shown}').hidden && (${name === 'viewer'} ? !document.getElementById('visual-viewer').hidden : true)`,
        ),
      );
      await sleep(400);
      for (const notice of [true, false]) {
        await evaluate(`(() => {
          const notice = document.getElementById('reload-notice');
          notice.textContent = 'Reload this page.';
          notice.hidden = ${!notice};
        })()`);
        const measured = await evaluate(where);
        const label = `${name} at ${width}: ${JSON.stringify(measured)}`;
        assert.equal(measured.notice > 0, notice, label);
        assert.equal(measured.top, 0, label);
        assert.equal(measured.strip, 0, `no strip under the pane: ${label}`);
        assert.equal(measured.pageScrolls, false, label);
      }
      if (width === 700) await shot(`${name}-height-700`);
    }
});

test('a visual named in chat has its Archive button on the line, and the Visuals icon leaves an open visual', async (t) => {
  const seed = await seeded(t);
  const { evaluate, open, shot } = await openedDashboard(t, seed);
  const named = seed.visuals[0];
  const posted = await fetch(`${seed.url}/api/messages`, {
    method: 'POST',
    headers: userHeaders(seed.app),
    body: JSON.stringify({
      from: 'user',
      conversationId: 'work',
      text: `Please read \`${named.id}\` before the review.`,
    }),
  });
  assert.equal(posted.status, 201);
  await evaluate(`location.hash = '#team-chat'`);
  await until('the chat', () => evaluate(`!document.getElementById('team-chat').hidden`));
  await evaluate(`document.querySelector('[data-conversation="work"]').click()`);
  await until('the reference', () => evaluate(`Boolean(document.querySelector('.message .visual-ref-archive'))`));
  const line = await evaluate(`(() => {
    const group = document.querySelector('.message .visual-ref-group');
    const link = group.querySelector('.visual-ref').getBoundingClientRect();
    const button = group.querySelector('.visual-ref-archive');
    const box = button.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { onButton: top === button, sameLine: Math.abs(box.top - link.top) < 12, label: button.textContent };
  })()`);
  assert.deepEqual(line, { onButton: true, sameLine: true, label: 'Archive' });
  await shot('chat-visual-reference');

  await evaluate(`document.querySelector('.message .visual-ref-archive').click()`);
  await until('the reference to offer Restore', () =>
    evaluate(`document.querySelector('.message .visual-ref-archive')?.textContent === 'Restore'`),
  );
  await evaluate(`document.querySelector('.message .visual-ref').click()`);
  await until('the viewer', () => evaluate(`!document.getElementById('visual-viewer').hidden`));
  assert.match(await evaluate(`document.getElementById('visual-meta').textContent`), /Archived/);

  // A real click on the rail icon leaves the open visual for the list.
  await evaluate(`document.querySelector('.rail-link[data-view="visuals"]').click()`);
  await until('the list', () => evaluate(`!document.getElementById('visuals-index').hidden`));
  assert.equal(await evaluate(`location.hash`), '#visuals');
  assert.equal(await evaluate(`document.getElementById('visual-viewer').hidden`), true);
  await open('visuals');
});
