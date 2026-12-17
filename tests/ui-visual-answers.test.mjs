import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, settle } from './ui-fixture.mjs';
import { ID, record, section, versionOf, viewer, withVisuals } from './ui-visuals-fixture.mjs';
import { answerState, answerText, reportedAnswer } from '../public/visual-answers.js';

const SECTIONS = [section('a', 'a1'), section('ask', 'ask1')];
const DATABASE = {
  id: 'database',
  key: '00000000000000aa',
  type: 'choice',
  label: 'Which database? <img src=x onerror="window.injected = true">',
  options: [
    { id: 'sqlite', label: 'SQLite' },
    { id: 'postgres', label: 'Postgres' },
  ],
  default: 'sqlite',
};
const NOTES = { id: 'notes', key: '00000000000000bb', type: 'text', label: 'Notes' };
const WORKERS = { id: 'workers', key: '00000000000000cc', type: 'number', label: 'Workers', unit: 'workers' };
// The questions as the service sends them to the user: the author suggests SQLite, and the user has answered nothing.
const forms = () => [
  {
    sectionId: 'ask',
    block: 1,
    fields: [
      { ...DATABASE, answer: null, unsent: false, sent: null },
      { ...NOTES, answer: null, unsent: false, sent: null },
      { ...WORKERS, answer: null, unsent: false, sent: null },
    ],
  },
];

/** @param {any} t @param {{ visual?: any, versions?: Record<string, any>, timers?: any[] }} [options] */
async function answering(t, { visual = record({ openQuestions: 3 }), versions, timers = ['Date'] } = {}) {
  // The time of the list, which holds a click on Send back until the user could read what it shows.
  t.mock.timers.enable({ apis: timers, now: Date.parse('2026-11-04T12:00:00Z') });
  const ui = await viewer(t, {
    hash: `#visuals/${ID}`,
    visuals: [visual],
    versions: versions ?? { latest: versionOf(visual, 2, SECTIONS, { forms: forms() }) },
  });
  await settle();
  ui.attach();
  ui.fromFrame({ type: 'ready' });
  const rows = () =>
    [...ui.window.document.querySelectorAll('#visual-questions-list .visual-question')].map((row) => [
      row.querySelector('.visual-question-label').textContent,
      row.querySelector('.visual-question-state').textContent,
      row.querySelector('.visual-question-value').textContent,
    ]);
  const report = async (field, value) => {
    ui.fromFrame({ type: 'answer', field, value });
    await settle();
  };
  /** The user reads the list. */
  const read = () => t.mock.timers.tick(1500);
  return { ...ui, rows, report, read };
}

test('the dashboard lists the questions with what would be sent, and tells the frame what to show', async (t) => {
  const ui = await answering(t);
  const { $ } = ui;
  assert.equal(ui.window.injected, undefined);
  assert.equal($('#visual-questions').hidden, false);
  assert.equal($('#visual-questions img'), null);
  // The author's suggestion for the database is no answer: nothing is chosen, so nothing is sent.
  assert.equal($('#visual-questions-count').textContent, '0 of 3');
  assert.deepEqual(ui.rows(), [
    ['Which database? <img src=x onerror="window.injected = true">', 'Not sent: no answer', '—'],
    ['Notes', 'Not sent: no answer', '—'],
    ['Workers', 'Not sent: no answer', '—'],
  ]);
  assert.equal($('#visual-questions-send').hidden, true);
  assert.equal($('#visual-questions-bar').hidden, true);
  // The frame draws the controls from this, and the outline says where a question waits.
  assert.deepEqual(ui.answers.at(-1), {
    type: 'answers',
    readOnly: false,
    fields: { database: { state: 'open' }, notes: { state: 'open' }, workers: { state: 'open' } },
    targetOrigin: '*',
  });
  const marks = [...ui.window.document.querySelectorAll('.visual-outline-item')].map(
    (item) => item.querySelector('.visual-outline-questions')?.title ?? null,
  );
  assert.deepEqual(marks, [null, '3 questions wait for your answer']);
  // A click on a question shows it in the visual.
  ui.window.document.querySelector('.visual-question').click();
  assert.deepEqual(ui.posted.at(-1), { type: 'scrollTo', sectionId: 'ask', field: 'database', targetOrigin: '*' });
});

test('comments alone are no reason to send answers: the panel offers no answer that the user did not choose', async (t) => {
  const ui = await answering(t);
  ui.served.comments.push({
    id: 'vc-00000001',
    visualId: ID,
    version: 2,
    sectionId: null,
    sectionRev: null,
    block: null,
    quote: null,
    text: 'Shorter',
    status: 'draft',
    createdAt: '2026-11-04T11:00:00Z',
    updatedAt: '2026-11-04T11:00:00Z',
    sentAt: null,
    messageId: null,
    answeredIn: null,
  });
  ui.update(withVisuals(record({ openQuestions: 3, commentRevision: 1 })));
  await settle();
  // The author suggests SQLite and the user chose nothing: no button sends answers, with or without the comment.
  assert.deepEqual([ui.$('#visual-questions-send').hidden, ui.$('#visual-questions-bar').hidden], [true, true]);
  assert.deepEqual(
    ui.rows().map(([, state]) => state),
    ['Not sent: no answer', 'Not sent: no answer', 'Not sent: no answer'],
  );
  // Choosing the suggested option is the user's answer: it is listed as to be sent, with the comment.
  await ui.report('database', 'sqlite');
  assert.equal(ui.$('#visual-questions-send').textContent, 'Send 1 answer and 1 comment');
  assert.deepEqual(ui.rows()[0].slice(1), ['Will be sent', 'SQLite']);
});

test('the button over the document takes the user to the list of answers and marks the list for a moment', async (t) => {
  const ui = await answering(t, { timers: ['Date', 'setTimeout'] });
  const list = ui.$('#visual-questions');
  const focused = [];
  list.focus = (options) => focused.push(['list', options]);
  ui.$('#visual-questions-send').focus = (options) => focused.push(['send', options]);
  assert.equal(ui.$('#visual-questions-review').textContent, 'Review answers');
  assert.equal(list.classList.contains('revealed'), false);
  // The list can hold the focus, and no key reaches it on the way through the page.
  assert.equal(list.getAttribute('tabindex'), '-1');

  ui.click('#visual-questions-review');
  assert.equal(ui.scrolls.at(-1).element, list);
  // The focus goes to the list, which is read from its start, and not to Send: a key that is held on the button, or
  // pressed twice, must not send.
  assert.deepEqual(focused, [['list', { preventScroll: true }]]);
  assert.equal(list.classList.contains('revealed'), true);
  assert.deepEqual(ui.calls, []);
  t.mock.timers.tick(2399);
  assert.equal(list.classList.contains('revealed'), true);
  // Another click starts the moment again.
  ui.click('#visual-questions-review');
  t.mock.timers.tick(2399);
  assert.equal(list.classList.contains('revealed'), true);
  t.mock.timers.tick(1);
  assert.equal(list.classList.contains('revealed'), false);

  // The mark does not wait in a viewer that the user left.
  ui.click('#visual-questions-review');
  ui.click('#visual-back');
  await settle();
  assert.equal(list.classList.contains('revealed'), false);
});

test('an answer that the frame reports is stored by its question, and nothing else the frame says is', async (t) => {
  const ui = await answering(t);
  await ui.report('database', 'postgres');
  await ui.report('notes', 'Keep the files');
  await ui.report('workers', 4);
  assert.deepEqual(ui.calls, [
    ['PATCH', '/answers', { version: 2, answers: [{ key: DATABASE.key, value: 'postgres' }] }],
    ['PATCH', '/answers', { version: 2, answers: [{ key: NOTES.key, value: 'Keep the files' }] }],
    ['PATCH', '/answers', { version: 2, answers: [{ key: WORKERS.key, value: 4 }] }],
  ]);
  assert.deepEqual(ui.rows(), [
    ['Which database? <img src=x onerror="window.injected = true">', 'Will be sent', 'Postgres'],
    ['Notes', 'Will be sent', 'Keep the files'],
    ['Workers', 'Will be sent', '4 workers'],
  ]);
  // A stored answer is no problem to tell the user about, whatever the service answers it with.
  assert.deepEqual([ui.$('#visual-questions-error').hidden, ui.$('#visual-questions-error').textContent], [true, '']);
  assert.equal(ui.$('#visual-questions-bar-text').textContent, '3 answers not sent');
  assert.equal(ui.$('#visual-questions-send').textContent, 'Send 3 answers');
  assert.deepEqual(ui.answers.at(-1).fields.database, { value: 'postgres', state: 'unsent' });

  // Taking an answer back leaves the question open: the suggestion is no answer.
  await ui.report('database', null);
  assert.deepEqual(ui.calls.at(-1), [
    'PATCH',
    '/answers',
    { version: 2, answers: [{ key: DATABASE.key, value: null }] },
  ]);
  assert.deepEqual(ui.rows()[0].slice(1), ['Not sent: no answer', '—']);

  const before = ui.calls.length;
  for (const [field, value] of [
    ['missing', 'x'],
    ['constructor', 'x'],
    [{ toString: () => 'database' }, 'sqlite'],
    ['database', 'mysql'],
    ['database', ['sqlite']],
    ['database', undefined],
    ['notes', 7],
    ['notes', 'x'.repeat(2001)],
    ['workers', '4'],
    ['workers', Number.NaN],
    ['workers', Infinity],
  ])
    await ui.report(field, value);
  // A page that is not the frame of this visual reports nothing.
  ui.fromFrame({ type: 'answer', field: 'database', value: 'postgres' }, ui.window);
  await settle();
  assert.equal(ui.calls.length, before);

  // The service has the last word on an answer, and the panel says why it kept the earlier one.
  ui.served.failAnswer = 'Question notes: an answer goes to the author of the visual only.';
  await ui.report('notes', 'ask @worker');
  assert.equal(ui.$('#visual-questions-error').textContent, ui.served.failAnswer);
  assert.equal(ui.rows()[1][2], 'Keep the files');
});

test('Send answers sends the list that the panel shows, with the draft comments of the version', async (t) => {
  const ui = await answering(t);
  await ui.report('notes', 'Keep the files');
  ui.served.comments.push({
    id: 'vc-00000001',
    visualId: ID,
    version: 2,
    sectionId: null,
    sectionRev: null,
    block: null,
    quote: null,
    text: 'Shorter',
    status: 'draft',
    createdAt: '2026-11-04T11:00:00Z',
    updatedAt: '2026-11-04T11:00:00Z',
    sentAt: null,
    messageId: null,
    answeredIn: null,
  });
  ui.update(withVisuals(record({ openQuestions: 3, commentRevision: 1 })));
  await settle();
  assert.equal(ui.$('#visual-questions-send').textContent, 'Send 1 answer and 1 comment');

  ui.read();
  ui.click('#visual-questions-send');
  await settle();
  // The answer that the user gave; the questions without an answer, the suggested one included, are left out.
  assert.deepEqual(ui.calls.at(-1), ['POST', '/feedback', { version: 2, answers: { [NOTES.key]: 'Keep the files' } }]);
  assert.deepEqual(
    ui.rows().map(([, state, value]) => [state, value]),
    [
      ['Not sent: no answer', '—'],
      ['Sent', 'Keep the files'],
      ['Not sent: no answer', '—'],
    ],
  );
  assert.deepEqual(
    [
      ui.$('#visual-questions-send').hidden,
      ui.$('#visual-questions-bar').hidden,
      ui.$('#visual-questions-note').textContent,
    ],
    [true, true, '@lead has your answers so far.'],
  );
  assert.equal(ui.answers.at(-1).fields.notes.state, 'sent');

  // What the send did for an author that could not run is told, as for a comment.
  ui.served.delivery = { woke: 'lead' };
  await ui.report('workers', 3);
  ui.read();
  ui.click('#visual-questions-send');
  await settle();
  assert.equal(ui.$('#toast').textContent, '@lead was stopped and runs again to take it.');
  ui.served.delivery = {};

  // A refusal is shown, and the list is the service's again.
  await ui.report('workers', 2);
  ui.served.failAnswer = 'The questions or your answers changed since you reviewed them. Review them again, then send.';
  ui.read();
  ui.click('#visual-questions-send');
  await settle();
  assert.equal(ui.$('#visual-questions-error').textContent, ui.served.failAnswer);
  assert.equal(ui.$('#visual-questions-send').disabled, false);
});

test('a click on Send sends nothing that came into the list just before it', async (t) => {
  const ui = await answering(t);
  const { $ } = ui;
  const posts = () => ui.calls.filter(([method, path]) => method === 'POST' && path === '/feedback');
  const marked = () =>
    [...ui.window.document.querySelectorAll('#visual-questions-list .visual-question.unread')].map(
      (row) => row.querySelector('.visual-question-label').textContent,
    );
  // The list is new on the screen: the user has read none of it.
  ui.click('#visual-questions-send');
  await settle();
  assert.deepEqual([posts(), marked().length], [[], 3]);
  assert.equal(
    $('#visual-questions-error').textContent,
    '3 lines of this list changed just before you pressed Send, so nothing was sent. Read what is marked, then send again.',
  );
  ui.read();

  // Script in the frame reports an answer while the user presses the button: the list holds it at the click.
  await ui.report('notes', 'Also delete the backups');
  t.mock.timers.tick(30);
  ui.click('#visual-questions-send');
  await settle();
  assert.deepEqual(posts(), []);
  assert.deepEqual(marked(), ['Notes']);
  assert.deepEqual(ui.rows()[1], ['Notes', 'Changed just now', 'Also delete the backups']);
  assert.equal(
    $('#visual-questions-error').textContent,
    'One line of this list changed just before you pressed Send, so nothing was sent. Read what is marked, then send again.',
  );
  // An answer that is taken away changes what would be sent as well.
  ui.read();
  await ui.report('notes', null);
  t.mock.timers.tick(1499);
  ui.click('#visual-questions-send');
  await settle();
  assert.deepEqual([posts(), marked()], [[], ['Notes']]);

  // A line counts from when it changed, whatever else the service reports in between.
  await ui.report('notes', 'Keep the files');
  t.mock.timers.tick(1000);
  await ui.report('workers', 2);
  t.mock.timers.tick(500);
  ui.click('#visual-questions-send');
  await settle();
  assert.deepEqual([posts(), marked()], [[], ['Workers']]);
  t.mock.timers.tick(1000);
  ui.click('#visual-questions-send');
  await settle();
  assert.deepEqual(posts().at(-1)[2], {
    version: 2,
    answers: { [NOTES.key]: 'Keep the files', [WORKERS.key]: 2 },
  });
  assert.deepEqual([posts().length, marked(), $('#visual-questions-error').hidden], [1, [], true]);
});

test('an earlier version shows its answers and takes none; a visual without questions shows no panel', async (t) => {
  const visual = record();
  const sent = { value: 'postgres', at: '2026-11-04T11:00:00Z' };
  const earlier = [
    {
      sectionId: 'ask',
      block: 1,
      fields: [{ ...DATABASE, answer: { value: 'postgres' }, unsent: false, sent }],
    },
  ];
  const ui = await answering(t, {
    visual,
    versions: {
      latest: versionOf(visual, 2, SECTIONS),
      1: versionOf(visual, 1, SECTIONS, { forms: earlier }),
    },
  });
  assert.equal(ui.$('#visual-questions').hidden, true);
  assert.equal(ui.$('#visual-questions-bar').hidden, true);
  assert.deepEqual(ui.answers.at(-1), { type: 'answers', readOnly: false, fields: {}, targetOrigin: '*' });

  ui.click('#visual-version-previous');
  await settle();
  assert.deepEqual(ui.rows(), [[DATABASE.label, 'Sent', 'Postgres']]);
  assert.equal(
    ui.$('#visual-questions-note').textContent,
    'These are the questions of version 1. Answer them on the newest version.',
  );
  assert.equal(ui.$('#visual-questions-send').hidden, true);
  assert.deepEqual(
    [ui.answers.at(-1).readOnly, ui.answers.at(-1).fields.database],
    [true, { value: 'postgres', state: 'sent' }],
  );
  await ui.report('database', 'sqlite');
  assert.deepEqual(ui.calls, []);
});

test('the list of visuals says how many questions wait, and an answer from elsewhere is loaded', async (t) => {
  const visual = record({ openQuestions: 2 });
  const ui = await viewer(t, { hash: '#visuals', visuals: [visual], versions: {} });
  await settle();
  assert.equal(ui.$('.visual-card .visual-card-drafts').textContent, '2 questions');

  const open = await answering(t, { visual });
  const loads = open.asked.length;
  open.served.versions.latest.shown.forms[0].fields[1].answer = { value: 'From the phone' };
  open.update(withVisuals({ ...visual, answerRevision: 1 }));
  await settle();
  assert.equal(open.asked.length, loads + 1);
  assert.equal(open.rows()[1][2], 'From the phone');
});

test('an answer is put into words and a state by its question', () => {
  const multi = { type: 'multi', options: DATABASE.options };
  assert.deepEqual(
    [
      answerText(DATABASE, 'postgres'),
      answerText(multi, ['sqlite', 'postgres']),
      answerText(multi, []),
      answerText({ type: 'toggle' }, false),
      answerText(WORKERS, 3),
      answerText({ type: 'number' }, 3),
      // The whole text: what the user sends is what the list shows.
      answerText(NOTES, 'x'.repeat(2000)).length,
    ],
    ['Postgres', 'SQLite, Postgres', 'None of them', 'No', '3 workers', '3', 2000],
  );
  assert.deepEqual(
    [
      answerState({ answer: null, unsent: false }),
      // The author has an answer that the user took back.
      answerState({ answer: null, unsent: true }),
      answerState({ answer: { value: 'a' }, unsent: true }),
      answerState({ answer: { value: 'a' }, unsent: false }),
    ],
    ['open', 'unsent', 'unsent', 'sent'],
  );
  assert.deepEqual(
    [reportedAnswer(multi, ['postgres']), reportedAnswer(multi, ['x']), reportedAnswer({ type: 'toggle' }, true)],
    [['postgres'], undefined, true],
  );
  assert.equal(reportedAnswer({ type: 'toggle' }, 'true'), undefined);
  assert.equal(reportedAnswer({ type: 'range' }, 1), undefined);
});

test('a question whose sent answer was taken back says what the author still has', async (t) => {
  const visual = record({ openQuestions: 1 });
  const sent = { value: 'Keep the files', at: '2026-01-01T00:00:00.000Z' };
  const ui = await answering(t, {
    visual,
    versions: {
      latest: versionOf(visual, 2, SECTIONS, {
        forms: [{ sectionId: 'ask', block: 1, fields: [{ ...NOTES, answer: null, unsent: true, sent }] }],
      }),
    },
  });
  assert.deepEqual(ui.rows(), [['Notes', 'Will be taken back', 'No answer now; sent before: Keep the files']]);
  assert.equal(ui.$('#visual-questions-send').hidden, false);
  assert.deepEqual(ui.answers.at(-1).fields, { notes: { state: 'unsent' } });
});

test('a section that the user answers hide is not drawn, listed or answered, and a comment on it says so', async (t) => {
  const plan = { ...section('plan', 'plan1', 'Postgres plan'), when: 'database=postgres' };
  const comment = {
    id: 'vc-00000001',
    visualId: ID,
    version: 2,
    sectionId: 'plan',
    sectionRev: 'plan1',
    block: 0,
    quote: { text: 'SECRET-QUOTE-OF-HIDDEN-SECTION', prefix: '', suffix: '' },
    line: null,
    text: 'Why a server?',
    status: 'draft',
    createdAt: '2026-11-04T11:00:00Z',
    updatedAt: '2026-11-04T11:00:00Z',
    sentAt: null,
    messageId: null,
    answeredIn: null,
  };
  const sent = { ...comment, id: 'vc-00000002', status: 'sent', sentAt: '2026-11-04T11:30:00Z', messageId: 7 };
  const visual = record({ openQuestions: 1 });
  const latest = versionOf(visual, 2, [...SECTIONS, plan], {
    forms: [
      {
        sectionId: 'ask',
        block: 1,
        fields: [{ ...DATABASE, answer: { value: 'sqlite' }, unsent: true, sent: null }],
      },
      {
        sectionId: 'plan',
        block: 1,
        fields: [{ ...NOTES, answer: { value: 'Draft words' }, unsent: true, sent: null }],
      },
    ],
    comments: [comment, sent],
    hidden: ['plan'],
  });
  latest.working = { turn: 7, comments: [sent.id] };
  const ui = await answering(t, { visual, versions: { latest } });
  // The author works on the sent comment.
  ui.update({
    ...withVisuals(visual),
    agents: [{ ...initialState().agents[0], status: 'working', activeMessageId: 7 }],
  });
  await settle();
  const sectionsOf = (message) => message.sections.map((item) => item.id);
  const render = () => ui.posted.filter((message) => message.type === 'render').at(-1);
  const outline = () =>
    [...ui.window.document.querySelectorAll('.visual-outline-item')].map((item) => item.dataset.section);
  // The frame never gets the text of a hidden section, nor the draft of its question.
  assert.deepEqual(sectionsOf(render()), ['a', 'ask']);
  assert.equal(JSON.stringify(ui.posted).includes('Text of plan'), false);
  // Nor where a comment on it stands: no mark, no quote and no light.
  const marked = () => ui.marks.at(-1).comments.map((mark) => mark.id);
  const lit = () => ui.working.at(-1).targets.map((target) => target.id);
  assert.deepEqual([marked(), lit()], [[], []]);
  assert.equal(JSON.stringify([ui.marks, ui.working]).includes('SECRET'), false);
  assert.deepEqual(outline(), ['a', 'ask']);
  assert.deepEqual(ui.rows(), [
    ['Which database? <img src=x onerror="window.injected = true">', 'Will be sent', 'SQLite'],
  ]);
  assert.deepEqual(Object.keys(ui.answers.at(-1).fields), ['database']);
  assert.equal(JSON.stringify(ui.answers).includes('Draft words'), false);
  assert.equal(ui.$('#visual-questions-count').textContent, '1 of 1');
  // A frame that reports an answer to the hidden question is not heard.
  await ui.report('notes', 'Forged');
  assert.deepEqual(ui.calls, []);
  assert.equal(
    ui.window.document.querySelector(`[data-comment="${comment.id}"] .visual-comment-where`).textContent,
    'Postgres plan (hidden by your answers)',
  );

  // The answer that shows the section draws it, and marks it as new on the screen.
  latest.shown.hidden = [];
  await ui.report('database', 'postgres');
  assert.deepEqual(sectionsOf(render()), ['a', 'ask', 'plan']);
  assert.deepEqual(render().flash, ['plan']);
  assert.deepEqual(outline(), ['a', 'ask', 'plan']);
  assert.deepEqual([marked(), lit()], [[comment.id, sent.id], [sent.id]]);
  assert.equal(ui.rows().length, 2);
  assert.equal(
    ui.window.document.querySelector(`[data-comment="${comment.id}"] .visual-comment-where`).textContent,
    'Postgres plan',
  );
});
