import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { createApp, ROOT } from '../src/server.mjs';
import { main } from '../src/cli.mjs';
import { matchExpression, searchInstant, searchLimit } from '../src/search.mjs';
import { offlinePricing } from './offline-pricing.mjs';
import { userHeaders } from './identity-fixture.mjs';
import { freePort, listenLocal, shortTempDir, temporaryMuHome } from './isolation.mjs';

const agent = (id) => ({ id, role: id === 'lead' ? 'lead' : 'worker', adapter: 'manual', cwd: ROOT, task: '' });

const refused = (operation, pattern) =>
  assert.throws(operation, (/** @type {any} */ error) => error.status === 400 && pattern.test(error.message));

test('a query becomes quoted FTS5 terms, so punctuation and operator words are searched for, not parsed', () => {
  assert.equal(matchExpression('deploy staging'), '"deploy" "staging"');
  assert.equal(matchExpression('task-1a2b3c4d'), '"task-1a2b3c4d"');
  assert.equal(matchExpression('"merge queue" fail*'), '"merge queue" "fail"*');
  assert.equal(matchExpression('cats AND NOT (dogs) NEAR'), '"cats" "AND" "NOT" "(dogs)" "NEAR"');
  assert.equal(matchExpression('say "hi'), '"say" "hi"');
  assert.equal(matchExpression('  ---  café  '), '"café"');
  assert.equal(matchExpression('a\0b "c\0d"'), '"a" "b" "c d"');
  refused(() => matchExpression(''), /at least one word/);
  refused(() => matchExpression('\0 \x01'), /at least one word/);
  refused(() => matchExpression(' -- "#" * '), /at least one word/);
  refused(() => matchExpression(null), /q must be a string/);
  refused(() => matchExpression('x'.repeat(501)), /at most 500/);
});

test('since and until take a date or a time with a zone, and a limit stays within bounds', () => {
  assert.equal(searchInstant('2026-12-07', 'since'), '2026-12-07T00:00:00.000Z');
  assert.equal(searchInstant('2026-12-07T20:40+01:00', 'until'), '2026-12-07T19:40:00.000Z');
  assert.equal(searchInstant('2026-12-07 20:40 Europe/Berlin', 'until'), '2026-12-07T19:40:00.000Z');
  refused(() => searchInstant('2026-12-07T20:40', 'since'), /^since: Cannot read the time/);
  refused(() => searchInstant('yesterday', 'until'), /^until: Cannot read the time/);
  refused(() => searchInstant('2026-02-30', 'since'), /^since: .*not a valid date/);
  assert.equal(searchLimit(undefined), 20);
  assert.equal(searchLimit('100'), 100);
  for (const bad of ['0', '101', '-1', '1.5', 'x'])
    refused(() => searchLimit(bad), /limit must be an integer from 1 to 100/);
});

function populated() {
  const store = new Store();
  store.createAgent(agent('lead'));
  store.createAgent(agent('worker'));
  store.createConversation({ id: 'work', kind: 'room', name: 'Work', members: ['lead', 'worker'], createdBy: 'lead' });
  return store;
}

test('search ranks the best match first and returns the fields of a hit with a marked snippet', () => {
  const store = populated();
  const long = `${'filler '.repeat(40)}the flaky deploy pipeline failed again${' filler'.repeat(40)}`;
  const weak = store.addMessage('1', 'lead', long, 'work');
  const strong = store.addMessage('2', 'worker', 'Deploy flaky', 'work');
  store.addMessage('3', 'worker', 'Nothing relevant', 'work');
  const hits = store.search('"flaky" "deploy"', { conversationIds: null, limit: 10 });
  assert.deepEqual(
    hits.map((hit) => hit.id),
    [strong.id, weak.id],
  );
  assert.deepEqual(hits[0], {
    id: strong.id,
    conversationId: 'work',
    from: 'worker',
    createdAt: strong.createdAt,
    snippet: '«Deploy» «flaky»',
  });
  assert.match(hits[1].snippet, /^….*«flaky» «deploy» pipeline failed again.*…$/);
  assert.doesNotMatch(hits[1].snippet, /\n/);
  assert.equal(store.search('"flaky"', { conversationIds: null, limit: 1 }).length, 1);
  store.close();
});

test('search stems words, matches prefixes and phrases, and finds IDs and unicode', () => {
  const store = populated();
  store.addMessage('1', 'lead', 'Deploying the fix for `task-1a2b3c4d` to staging', 'work');
  store.addMessage('2', 'lead', 'The merge queue is stuck; queue merge later', 'work');
  store.addMessage('3', 'lead', 'Café résumé', 'work');
  const find = (query) =>
    store.search(matchExpression(query), { conversationIds: null, limit: 10 }).map((hit) => hit.id);
  assert.deepEqual(find('deploy'), [1]);
  assert.deepEqual(find('task-1a2b3c4d'), [1]);
  assert.deepEqual(find('1a2b3c4d'), [1]);
  assert.deepEqual(find('stag*'), [1]);
  assert.deepEqual(find('"merge queue"'), [2]);
  assert.deepEqual(find('queue merge').sort(), [2]);
  assert.deepEqual(find('cafe resume'), [3]);
  assert.deepEqual(find('absent'), []);
  store.close();
});

test('search stays within the given conversations and the time bounds', () => {
  const store = populated();
  const a = store.addMessage('1', 'lead', 'alpha plan', 'work');
  const b = store.addMessage('2', 'user', 'alpha plan', 'common');
  const c = store.addMessage('3', 'lead', 'alpha plan', 'dm-lead');
  const stamp = (message, createdAt) =>
    store.db.prepare("UPDATE messages SET data=json_set(data,'$.createdAt',?) WHERE id=?").run(createdAt, message.id);
  stamp(a, '2026-12-01T10:00:00.000Z');
  stamp(b, '2026-12-03T10:00:00.000Z');
  stamp(c, '2026-12-05T10:00:00.000Z');
  const ids = (options) =>
    store
      .search('"alpha"', { limit: 10, ...options })
      .map((hit) => hit.id)
      .sort();
  assert.deepEqual(ids({ conversationIds: null }), [a.id, b.id, c.id]);
  assert.deepEqual(ids({ conversationIds: ['work', 'common'] }), [a.id, b.id]);
  assert.deepEqual(ids({ conversationIds: [] }), []);
  assert.deepEqual(ids({ conversationIds: null, since: '2026-12-03T10:00:00.000Z' }), [b.id, c.id]);
  assert.deepEqual(ids({ conversationIds: null, until: '2026-12-03T10:00:00.000Z' }), [a.id, b.id]);
  assert.deepEqual(
    ids({ conversationIds: null, since: '2026-12-02T00:00:00.000Z', until: '2026-12-04T00:00:00.000Z' }),
    [b.id],
  );
  store.close();
});

test('every form of the search statement reads the index and fetches messages by ID; none scans the message history', () => {
  const store = populated();
  store.addMessage('1', 'lead', 'alpha', 'work');
  // The statements that store.search really prepares, with the plan of each.
  const prepare = store.db.prepare.bind(store.db);
  const statements = [];
  store.db.prepare = (sql) => {
    if (sql.includes('message_search MATCH')) statements.push(sql);
    return prepare(sql);
  };
  const since = '2026-01-01T00:00:00.000Z';
  const forms = [
    { conversationIds: null },
    { conversationIds: ['work', 'common'] },
    { conversationIds: ['work'], since, until: since },
  ];
  for (const form of forms) store.search('"alpha"', { limit: 5, ...form });
  store.db.prepare = prepare;
  assert.equal(statements.length, forms.length);
  for (const sql of statements) {
    const parameters = Array.from({ length: (sql.match(/\?/g) || []).length }, () => 'alpha');
    const plan = store.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...parameters)
      .map((row) => String(row.detail));
    assert.ok(
      plan.some((detail) => /VIRTUAL TABLE INDEX/.test(detail)),
      plan.join('\n'),
    );
    assert.ok(
      plan.some((detail) => /SEARCH m USING INTEGER PRIMARY KEY/.test(detail)),
      plan.join('\n'),
    );
    assert.deepEqual(
      plan.filter((detail) => /^SCAN m\b/.test(detail)),
      [],
    );
  }
  store.close();
});

test('messages stored before the search existed are indexed when the store opens, once, and only the missing ones later', async (t) => {
  const filename = join(await shortTempDir(t, 'search-migration'), 'mu.sqlite');
  const old = new DatabaseSync(filename);
  old.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, transport_id TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
    CREATE TABLE inbox (agent_id TEXT NOT NULL, message_id INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent_id,message_id));`);
  const insert = old.prepare('INSERT INTO messages (transport_id,data) VALUES (?,?)');
  // The first one has no conversation yet: it belongs to Common, and the search finds it there.
  insert.run('a', JSON.stringify({ from: 'user', text: 'legacy zebra', createdAt: '2026-01-01T00:00:00Z' }));
  insert.run(
    'b',
    JSON.stringify({ from: 'user', conversationId: 'common', text: 'second zebra', createdAt: '2026-01-02T00:00:00Z' }),
  );
  insert.run('c', JSON.stringify({ from: 'user', conversationId: 'common', createdAt: '2026-01-03T00:00:00Z' }));
  old.close();
  let store = new Store(filename);
  const find = () =>
    store
      .search('"zebra"', { conversationIds: ['common'], limit: 10 })
      .map((hit) => hit.id)
      .sort();
  assert.deepEqual(find(), [1, 2]);
  const added = store.addMessage('d', 'user', 'new zebra');
  assert.deepEqual(find(), [1, 2, added.id]);
  store.close();

  // A version without the search stores a message and leaves it out of the index; the next start indexes it alone.
  const unaware = new DatabaseSync(filename);
  unaware
    .prepare('INSERT INTO messages (transport_id,data) VALUES (?,?)')
    .run(
      'e',
      JSON.stringify({ from: 'user', conversationId: 'common', text: 'late zebra', createdAt: '2026-01-05T00:00:00Z' }),
    );
  unaware.close();
  store = new Store(filename);
  assert.deepEqual(find(), [1, 2, added.id, added.id + 1]);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM message_search').get().n, 5);
  store.close();
});

class FakeChat extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.state = { connected: true };
  }
  async start() {}
  async connect() {}
  close() {}
  async syncConversation() {}
  async send(from, text, conversationId, meta = {}) {
    return this.options.onMessage(crypto.randomUUID(), from, text, conversationId, meta);
  }
}

async function team(t) {
  const port = await freePort();
  const app = await createApp({
    home: await temporaryMuHome(t),
    port,
    dataDir: await shortTempDir(t, 'search-api'),
    chatFactory: (options) => new FakeChat(options),
    pricing: offlinePricing(),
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
  const agentAs = (id) => as({ 'Content-Type': 'application/json', Authorization: `Bearer ${app.identity.issue(id)}` });
  const created = async (path, body) => assert.equal((await user('POST', path, body)).status, 201, path);
  await created('/api/agents', { id: 'lead', role: 'lead', adapter: 'manual', cwd: ROOT, task: '' });
  for (const id of ['worker', 'outsider'])
    await created('/api/agents', { id, role: 'worker', adapter: 'manual', cwd: ROOT, task: '', from: 'lead' });
  await created('/api/conversations', { kind: 'room', id: 'work', name: 'Work', from: 'lead', members: ['worker'] });
  await created('/api/conversations', { kind: 'room', id: 'secret', name: 'Secret', from: 'lead', members: [] });
  return { app, url, user, lead: agentAs('lead'), worker: agentAs('worker'), outsider: agentAs('outsider') };
}

test('the search API shows a caller only the conversations it is a member of', async (t) => {
  const { user, lead, worker, outsider } = await team(t);
  const post = async (as, conversationId, text) =>
    (await as('POST', '/api/messages', { conversationId, text })).body.id;
  const inWork = await post(worker, 'work', 'The kraken is in the work room');
  const inSecret = await post(lead, 'secret', 'The kraken is in the secret room');
  const inCommon = await post(user, 'common', 'A kraken sighting in common');
  const inLeadChat = await post(user, 'dm-lead', 'Private kraken note for the lead');
  const inWorkerChat = await post(user, 'dm-worker', 'Private kraken note for the worker');
  const search = (as, query = 'kraken') => as('GET', `/api/search?q=${encodeURIComponent(query)}`);
  const ids = async (as, query) => (await search(as, query)).body.results.map((hit) => hit.id).sort();

  assert.deepEqual(await ids(user), [inWork, inSecret, inCommon, inLeadChat, inWorkerChat].sort());
  // The lead belongs to the most conversations, and still never reads another agent's private chat.
  assert.deepEqual(await ids(lead), [inWork, inSecret, inCommon, inLeadChat].sort());
  assert.deepEqual(await ids(worker), [inWork, inCommon, inWorkerChat].sort());
  assert.deepEqual(await ids(outsider), [inCommon]);
  const hit = (await search(worker, 'work room')).body.results[0];
  assert.deepEqual(Object.keys(hit), ['id', 'conversationId', 'from', 'createdAt', 'snippet']);
  assert.deepEqual([hit.id, hit.conversationId, hit.from], [inWork, 'work', 'worker']);
  assert.match(hit.snippet, /«work» «room»/);

  // A conversation filter must name a conversation of the caller, as history does.
  const scoped = (as, conversation) => as('GET', `/api/search?q=kraken&conversation=${conversation}`);
  assert.deepEqual(
    (await scoped(worker, 'work')).body.results.map((result) => result.id),
    [inWork],
  );
  assert.equal((await scoped(worker, 'secret')).status, 403);
  assert.equal((await scoped(outsider, 'dm-lead')).status, 403);
  assert.equal((await scoped(user, 'nowhere')).status, 404);
  assert.deepEqual(
    (await scoped(user, 'secret')).body.results.map((result) => result.id),
    [inSecret],
  );
});

test('the search API checks its parameters and applies the time bounds and the limit', async (t) => {
  const { app, user, lead } = await team(t);
  const first = (await lead('POST', '/api/messages', { conversationId: 'work', text: 'beacon one' })).body;
  const second = (await lead('POST', '/api/messages', { conversationId: 'work', text: 'beacon two' })).body;
  app.store.db
    .prepare("UPDATE messages SET data=json_set(data,'$.createdAt',?) WHERE id=?")
    .run('2026-12-01T12:00:00.000Z', first.id);
  app.store.db
    .prepare("UPDATE messages SET data=json_set(data,'$.createdAt',?) WHERE id=?")
    .run('2026-12-09T12:00:00.000Z', second.id);
  const ids = async (query) => (await user('GET', `/api/search?q=beacon${query}`)).body.results.map((hit) => hit.id);
  assert.deepEqual(await ids('&until=2026-12-05'), [first.id]);
  assert.deepEqual(await ids('&since=2026-12-05'), [second.id]);
  assert.deepEqual(await ids('&since=2026-12-01T13:00%2B01:00&until=2026-12-01T12:00Z'), [first.id]);
  assert.equal((await ids('&limit=1')).length, 1);
  // A NUL in the query separates words; it must not reach FTS5 inside a quoted term.
  assert.deepEqual(await ids('%00one'), [first.id]);

  const refusal = async (query, pattern) => {
    const response = await user('GET', `/api/search${query}`);
    assert.equal(response.status, 400, query);
    assert.match(response.body.error, pattern);
  };
  await refusal('', /q must be a string/);
  await refusal('?q=%20--%20', /at least one word/);
  await refusal('?q=beacon&limit=0', /limit must be an integer from 1 to 100/);
  await refusal('?q=beacon&since=soon', /^since: Cannot read the time/);
  await refusal('?q=beacon&since=2026-12-09&until=2026-12-01', /since must not be after until/);
});

test('search asks the service for the query, and passes the filters through', async (t) => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: [] }));
  });
  const port = await listenLocal(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = {
    MU_URL: `http://127.0.0.1:${port}`,
    MU_AGENT_ID: 'lead',
    MU_TOKEN: 'a'.repeat(64),
    MU_CONVERSATION_ID: 'work',
  };
  assert.deepEqual(await main(['search', 'merge', 'queue'], env), { results: [] });
  await main(
    [
      'search',
      '"merge queue" fail*',
      '--room',
      'issue-42',
      '--since',
      '2026-12-01',
      '--until',
      '2026-12-07T20:40+01:00',
      '--limit',
      '5',
    ],
    env,
  );
  assert.deepEqual(calls, [
    '/api/search?q=merge+queue',
    '/api/search?q=%22merge+queue%22+fail*&conversation=issue-42&since=2026-12-01&until=2026-12-07T20%3A40%2B01%3A00&limit=5',
  ]);
  await assert.rejects(main(['search'], env), /Missing search query/);
  await assert.rejects(main(['search', 'x', '--limit', '101'], env), /--limit must be between 1 and 100/);
  assert.equal(calls.length, 2);
});
