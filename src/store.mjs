import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';

// Every table keeps its record as JSON text in the data column.
const parseData = (row) => JSON.parse(/** @type {string} */ (row.data));

export const STATUSES = ['idle', 'working', 'blocked', 'done', 'stopped', 'error'];
// A mention in prose: what comes before it, then the name. Emails and scoped package names such as @scope/pkg are
// not mentions.
export const MENTION = /(^|[^\w@/])@([a-z][a-z0-9-]{0,23})(?![a-z0-9-]|\/[\w@.-])/gi;
// Code spans and code blocks are not prose.
export const CODE = /(```|~~~)[\s\S]*?(?:\1|$)|(`+)[\s\S]*?\2/g;
export function mentions(text) {
  const prose = text.replace(CODE, ' ');
  return [...new Set([...prose.matchAll(MENTION)].map((match) => match[2].toLowerCase()))];
}

// The kinds of record a `change` event can name. The dashboard stream sends only the records a change names, so a
// change that named nothing, or the wrong record, would leave every open dashboard stale.
export const CHANGE_KINDS = Object.freeze([
  'agents',
  'conversations',
  'tasks',
  'waiting',
  'activities',
  'visuals',
  'reminders',
  'digest',
  'contexts',
]);

// The states of a message's full context: asked for, being written by its agent, written, or failed. A written one is
// final; a failed one, or one whose agent can no longer run a turn, is asked for again by the next request.
export const CONTEXT_STATUSES = Object.freeze(['pending', 'running', 'ready', 'failed']);
// A message carries its written context, which is what agents read; the dashboard follows the other states too.
const withContext = (row) => {
  const message = { id: row.id, ...parseData(row) };
  if (row.context) {
    const context = JSON.parse(/** @type {string} */ (row.context));
    if (context.status === 'ready')
      message.fullContext = { text: context.text, agentId: context.agentId, createdAt: context.completedAt };
  }
  return message;
};
// Every message read takes its context in the same statement; the join is a primary-key lookup per message.
const MESSAGE_COLUMNS =
  'm.id,m.data,c.data AS context FROM messages m LEFT JOIN message_contexts c ON c.message_id=m.id';

export class Store extends EventEmitter {
  // A `change` event carries what changed: a list of `[kind, id]`, where a null id means any record of that kind.
  emit(name, ...args) {
    if (name === 'change') {
      const [changes] = args;
      if (
        !Array.isArray(changes) ||
        !changes.every(
          (change) =>
            Array.isArray(change) &&
            CHANGE_KINDS.includes(change[0]) &&
            (change[1] === null || typeof change[1] === 'string'),
        )
      )
        throw new Error('A store change lists what changed as [kind, id or null] pairs');
      if (this.batchingChanges) {
        this.transactionChanged = true;
        this.transactionChanges.push(...changes);
        return true;
      }
    }
    return super.emit(name, ...args);
  }
  changed(...changes) {
    this.emit('change', changes);
  }
  transaction(operation) {
    if (this.batchingChanges) throw new Error('Nested store transactions are not supported');
    this.batchingChanges = true;
    this.transactionChanged = false;
    this.transactionChanges = [];
    this.db.exec('BEGIN');
    let result;
    try {
      result = operation();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.transactionChanged = false;
      throw error;
    } finally {
      this.batchingChanges = false;
    }
    if (this.transactionChanged) this.emit('change', this.transactionChanges);
    return result;
  }
  constructor(filename = ':memory:', { commonChannel = '#mu', uploads = null } = {}) {
    super();
    this.uploads = uploads;
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, transport_id TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (agent_id TEXT NOT NULL REFERENCES agents(id), message_id INTEGER NOT NULL REFERENCES messages(id), acknowledged INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent_id,message_id));
      CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      -- The page of a message's HTML attachment. The message keeps only its title and size, so that the state, the
      -- history and the turn prompts never carry the page.
      CREATE TABLE IF NOT EXISTS attachments (message_id INTEGER PRIMARY KEY REFERENCES messages(id), html TEXT NOT NULL);
      -- The pictures of a message, by their place in it from 1. The message keeps their type and size only, for the
      -- same reason as an attachment's page.
      CREATE TABLE IF NOT EXISTS message_images (message_id INTEGER NOT NULL REFERENCES messages(id), position INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(message_id, position));
      -- The role files of the Mu home as the service last saw them, so that a change shows up once, also across restarts.
      CREATE TABLE IF NOT EXISTS role_files (name TEXT PRIMARY KEY, data TEXT NOT NULL);
      -- The full context of a message: an agent's explanation, in plain words, of what the message is about, which the
      -- user asks for from the message. Messages never change, so it is a record of its own.
      CREATE TABLE IF NOT EXISTS message_contexts (message_id INTEGER PRIMARY KEY REFERENCES messages(id), data TEXT NOT NULL);
      -- The runner looks for contexts to write on every kick, and written ones accumulate.
      CREATE INDEX IF NOT EXISTS message_context_status ON message_contexts(json_extract(data,'$.status'));
      -- The full-text index of the messages, by message ID. Messages never change, so each one is indexed once, in the
      -- transaction that stores it; the conversation is kept to scope a search without reading the message.
      CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(text, conversation_id UNINDEXED, tokenize='porter unicode61');
      CREATE TABLE IF NOT EXISTS eval_runs (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS eval_results (run_id INTEGER NOT NULL REFERENCES eval_runs(id), digest TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(run_id,digest));
      CREATE INDEX IF NOT EXISTS eval_result_history ON eval_results(digest,run_id DESC);
      -- History reads filter on the conversation: GET /api/state reads the latest messages of every conversation, and
      -- the dashboard pages through one. Without this index each read parses every stored message; when the dashboard
      -- state was rebuilt on each change, that blocked the event loop for seconds per change and stalled HTTP and IRC.
      -- The expression must match the one in messages() exactly, or SQLite does not use the index.
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(json_extract(data,'$.conversationId'), id);
      CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(agent_id, acknowledged, message_id);`);
    this.db.exec('BEGIN');
    try {
      if (!this.conversation('common'))
        this.insertConversation({
          id: 'common',
          kind: 'common',
          name: 'Common',
          channel: commonChannel,
          members: ['user'],
          createdBy: 'user',
        });
      for (const row of this.db.prepare('SELECT id,data FROM messages').all()) {
        const message = parseData(row);
        if (!message.conversationId)
          this.db
            .prepare('UPDATE messages SET data=? WHERE id=?')
            .run(JSON.stringify({ ...message, conversationId: 'common' }), row.id);
      }
      // Indexes the messages that have no index entry: all of them in a database from before the search, and any that
      // an older version stored after it. Message IDs only grow, so the newest indexed one marks the rest.
      this.db.exec(`INSERT INTO message_search (rowid,text,conversation_id)
        SELECT id, COALESCE(json_extract(data,'$.text'),''), json_extract(data,'$.conversationId') FROM messages
        WHERE id > (SELECT COALESCE(MAX(rowid),0) FROM message_search)`);
      for (const row of this.db.prepare('SELECT id,data FROM agents').all()) {
        let agent = parseData(row);
        const stored = agent;
        if (!agent.conversationId)
          agent = {
            ...agent,
            conversationId: 'common',
            sessionIds: agent.sessionIds || (agent.sessionId ? { common: agent.sessionId } : {}),
          };
        // A saved result covers every message of the turn that produced it; before a turn could cover several, it named one.
        if (agent.pendingResult && !agent.pendingResult.messageIds) {
          const { messageId, ...saved } = agent.pendingResult;
          agent = { ...agent, pendingResult: { ...saved, messageIds: [messageId] } };
        }
        if (agent !== stored) this.db.prepare('UPDATE agents SET data=? WHERE id=?').run(JSON.stringify(agent), row.id);
        this.ensureDirect(agent.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // A context that a process was writing when the service ended is asked for again; nothing of it was saved.
    for (const context of this.openContexts())
      if (context.status === 'running') this.saveContext({ ...context, status: 'pending', startedAt: null });
    for (const agent of this.agents()) {
      if (agent.status === 'working' || agent.activeMessageId)
        this.updateAgent(agent.id, {
          status: 'error',
          activeMessageId: null,
          lastError:
            'Server restarted during a turn. Inspect the work, then set status idle to retry the unacknowledged messages.',
        });
    }
  }
  agent(id) {
    const row = this.db.prepare('SELECT data FROM agents WHERE id=?').get(id);
    if (!row) return null;
    return {
      ...parseData(row),
      pending: this.db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE agent_id=? AND acknowledged=0').get(id).n,
    };
  }
  agents() {
    return this.db
      .prepare('SELECT id FROM agents ORDER BY rowid')
      .all()
      .map((row) => this.agent(row.id));
  }
  conversation(id) {
    const row = this.db.prepare('SELECT data FROM conversations WHERE id=?').get(id);
    if (!row) return null;
    const conversation = parseData(row);
    if (conversation.kind === 'common')
      conversation.members = [
        'user',
        ...this.db
          .prepare("SELECT id FROM agents WHERE json_extract(data,'$.analysis') IS NULL ORDER BY rowid")
          .all()
          .map((agent) => agent.id),
      ];
    return conversation;
  }
  conversations() {
    return this.db
      .prepare('SELECT id FROM conversations ORDER BY rowid')
      .all()
      .map((row) => this.conversation(row.id));
  }
  insertConversation(input) {
    const conversation = { ...input, members: [...new Set(input.members)], createdAt: new Date().toISOString() };
    this.db
      .prepare('INSERT INTO conversations (id,data) VALUES (?,?)')
      .run(conversation.id, JSON.stringify(conversation));
    return conversation;
  }
  ensureDirect(agentId) {
    const id = `dm-${agentId}`;
    if (!this.conversation(id)) {
      this.insertConversation({
        id,
        kind: 'direct',
        name: `@${agentId}`,
        channel: `${this.conversation('common').channel}-${id}`,
        members: ['user', agentId],
        createdBy: 'user',
      });
      this.changed(['conversations', id]);
    }
    return this.conversation(id);
  }
  createConversation(input) {
    if (this.conversation(input.id)) throw new Error(`Conversation ${input.id} already exists`);
    for (const member of input.members)
      if (member !== 'user' && !this.agent(member)) throw new Error(`Unknown member @${member}`);
    const conversation = this.insertConversation({
      ...input,
      channel: `${this.conversation('common').channel}-room-${input.id}`,
      members: ['user', ...input.members],
    });
    this.changed(['conversations', conversation.id]);
    return conversation;
  }
  addMembers(id, members) {
    const conversation = this.conversation(id);
    if (!conversation) throw new Error(`Unknown conversation ${id}`);
    if (conversation.kind !== 'room') throw new Error('Only task rooms can invite additional members');
    for (const member of members)
      if (member !== 'user' && !this.agent(member)) throw new Error(`Unknown member @${member}`);
    const updated = { ...conversation, members: [...new Set([...conversation.members, ...members])] };
    this.db.prepare('UPDATE conversations SET data=? WHERE id=?').run(JSON.stringify(updated), id);
    this.changed(['conversations', id]);
    return updated;
  }
  createAgent(input) {
    if (this.agent(input.id)) throw new Error(`Agent @${input.id} already exists`);
    const now = new Date().toISOString();
    const agent = {
      conversationId: 'common',
      ...input,
      status: 'idle',
      sessionId: null,
      sessionIds: {},
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    this.db.prepare('INSERT INTO agents (id,data) VALUES (?,?)').run(agent.id, JSON.stringify(agent));
    this.ensureDirect(agent.id);
    // Analysis workers belong only to their private chat.
    this.changed(['agents', agent.id], ['conversations', 'common']);
    return this.agent(agent.id);
  }
  updateAgent(id, patch) {
    const agent = this.agent(id);
    if (!agent) throw new Error(`Unknown agent @${id}`);
    const updated = { ...agent, ...patch, updatedAt: new Date().toISOString() };
    delete updated.pending;
    this.db.prepare('UPDATE agents SET data=? WHERE id=?').run(JSON.stringify(updated), id);
    this.changed(['agents', id]);
    return this.agent(id);
  }
  // `attachment` is a checked HTML attachment, { type, title, html }; see src/attachments.mjs. `images` are checked
  // pictures, { type, width, height, bytes, data, key? }; see src/images.mjs. `files` are private upload records
  // that keep their original display name and generated key; see src/uploads.mjs. `choices` are the
  // labelled answers an agent offers the user; `answers` marks the user's response by the ID of the question, and
  // `choice` holds its label when the user clicked a button. Messages never change, so whether a question is answered
  // is read from its response.
  addMessage(transportId, from, text, conversationId = 'common', meta = {}) {
    /** @type {{ autoRouted?: boolean, attachment?: { type: string, title: string, html: string }, images?: {type: string, width: number, height: number, bytes?: number, data?: Buffer, key?: string, path?: string, name?: string}[], files?: (import('./uploads.mjs').UploadedFile | import('./uploads.mjs').StoredUploadReference)[], choices?: string[], answers?: number, choice?: string, turnConversationId?: string }} */
    const { autoRouted = false, attachment, images, files, choices, answers, choice, turnConversationId } = meta;
    const existing = this.db.prepare('SELECT id,data FROM messages WHERE transport_id=?').get(transportId);
    if (existing) return this.withUploadPaths({ id: existing.id, ...parseData(existing) });
    const conversation = this.conversation(conversationId);
    if (!conversation) throw new Error(`Unknown conversation ${conversationId}`);
    if (
      (conversation.kind !== 'common' || this.agent(from)?.analysis) &&
      from !== 'system' &&
      !conversation.members.includes(from)
    )
      throw new Error(`@${from} is not a member of ${conversationId}`);
    /** @type {Record<string, any>} */
    const message = {
      from,
      text,
      conversationId,
      mentions: mentions(text),
      ...(autoRouted && { autoRouted: true }),
      ...(attachment && {
        attachment: { type: attachment.type, title: attachment.title, bytes: Buffer.byteLength(attachment.html) },
      }),
      ...(images?.length && {
        images: images.map((image) => {
          const key = this.uploadKey(image);
          return {
            type: image.type,
            width: image.width,
            height: image.height,
            bytes: image.bytes ?? image.data?.length,
            ...(key ? { key } : !this.uploads && image.path ? { path: image.path } : {}),
            ...(image.name && { name: image.name }),
          };
        }),
      }),
      ...(files?.length && {
        files: files.map((file) => {
          const key = this.uploadKey(file);
          return {
            name: file.name,
            bytes: file.bytes,
            ...(key ? { key } : !this.uploads && 'path' in file && file.path ? { path: file.path } : {}),
            ...(file.image && { image: file.image }),
          };
        }),
      }),
      ...(choices && { choices }),
      ...(answers !== undefined && { answers, choice }),
      // The conversation of the author's turn, when the agent posted from a turn in another one: that turn's session
      // knows why it wrote the message, so it is the one that explains it.
      ...(turnConversationId && turnConversationId !== conversationId && { turnConversationId }),
      createdAt: new Date().toISOString(),
    };
    const recipients = [];
    this.db.exec('BEGIN');
    try {
      const { lastInsertRowid } = this.db
        .prepare('INSERT INTO messages (transport_id,data) VALUES (?,?)')
        .run(transportId, JSON.stringify(message));
      message.id = Number(lastInsertRowid);
      this.db
        .prepare('INSERT INTO message_search (rowid,text,conversation_id) VALUES (?,?,?)')
        .run(message.id, text, conversationId);
      if (attachment)
        this.db.prepare('INSERT INTO attachments (message_id,html) VALUES (?,?)').run(message.id, attachment.html);
      for (const [index, image] of (images ?? []).entries()) {
        if (!this.uploadKey(image))
          this.db
            .prepare('INSERT INTO message_images (message_id,position,data) VALUES (?,?,?)')
            .run(message.id, index + 1, image.data);
      }
      for (const agent of this.agents()) {
        const addressed =
          (conversation.kind === 'direct' && from !== 'system') ||
          message.mentions.includes('all') ||
          message.mentions.includes(agent.id);
        if (agent.id !== from && conversation.members.includes(agent.id) && addressed) {
          this.db.prepare('INSERT INTO inbox (agent_id,message_id) VALUES (?,?)').run(agent.id, message.id);
          recipients.push(agent.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // A recipient's count of queued messages changed.
    this.changed(...recipients.map((id) => /** @type {[string, string]} */ (['agents', id])));
    const visible = this.withUploadPaths(message);
    this.emit('message', visible);
    return visible;
  }

  /** @param {{key?: string, path?: string}} file */
  uploadKey(file) {
    const key = file.key ?? (file.path && this.uploads ? this.uploads.keyFromPath(file.path) : undefined);
    if (key && this.uploads) this.uploads.pathFor(key);
    return key;
  }

  /** @param {any} message */
  withUploadPaths(message) {
    if (!this.uploads) return message;
    const withPath = (file) => {
      try {
        const key = this.uploadKey(file);
        return key ? { ...file, key, path: this.uploads.pathFor(key) } : file;
      } catch (error) {
        if (error.status !== 404) throw error;
        const unavailable = { ...file, unavailable: true };
        delete unavailable.key;
        delete unavailable.path;
        return unavailable;
      }
    };
    return {
      ...message,
      ...(message.images && { images: message.images.map(withPath) }),
      ...(message.files && { files: message.files.map(withPath) }),
    };
  }

  messages(limit = 300, conversationId, before = Number.MAX_SAFE_INTEGER) {
    const rows =
      conversationId === undefined
        ? this.db.prepare(`SELECT ${MESSAGE_COLUMNS} WHERE m.id<? ORDER BY m.id DESC LIMIT ?`).all(before, limit)
        : this.db
            .prepare(
              `SELECT ${MESSAGE_COLUMNS} WHERE json_extract(m.data,'$.conversationId')=? AND m.id<? ORDER BY m.id DESC LIMIT ?`,
            )
            .all(conversationId, before, limit);
    return rows.reverse().map((row) => this.withUploadPaths(withContext(row)));
  }
  /**
   * The messages that match an FTS5 expression, best match first (BM25, then the newest). `conversationIds` limits the
   * search to those conversations, and null searches all of them; `since` and `until` are ISO instants, both inclusive.
   * @param {string} match
   * @param {{ conversationIds: string[] | null, since?: string, until?: string, limit: number }} options
   */
  search(match, { conversationIds, since, until, limit }) {
    if (conversationIds?.length === 0) return [];
    const where = ['message_search MATCH ?'];
    const parameters = [match];
    if (conversationIds) {
      where.push(`conversation_id IN (${conversationIds.map(() => '?').join(',')})`);
      parameters.push(...conversationIds);
    }
    for (const [bound, operator] of [
      [since, '>='],
      [until, '<='],
    ])
      if (bound !== undefined) {
        where.push(`json_extract(m.data,'$.createdAt') ${operator} ?`);
        parameters.push(bound);
      }
    return this.db
      .prepare(
        `SELECT message_search.rowid AS id, m.data, snippet(message_search,0,'«','»','…',16) AS snippet
         FROM message_search JOIN messages m ON m.id=message_search.rowid
         WHERE ${where.join(' AND ')} ORDER BY bm25(message_search), message_search.rowid DESC LIMIT ?`,
      )
      .all(...parameters, limit)
      .map((row) => {
        const message = parseData(row);
        return {
          id: Number(row.id),
          conversationId: message.conversationId,
          from: message.from,
          createdAt: message.createdAt,
          snippet: /** @type {string} */ (row.snippet).replace(/\s+/g, ' '),
        };
      });
  }
  // Ascending from the message after `after`; a dashboard that missed messages catches up with these.
  messagesAfter(conversationId, after, limit = 300) {
    return this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} WHERE json_extract(m.data,'$.conversationId')=? AND m.id>? ORDER BY m.id LIMIT ?`,
      )
      .all(conversationId, after, limit)
      .map((row) => this.withUploadPaths(withContext(row)));
  }
  // Reads the newest messages from one author after a conversation cursor, returned in chronological order.
  messagesFromAfter(conversationId, from, after, limit = 300) {
    return this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} WHERE json_extract(m.data,'$.conversationId')=? AND json_extract(m.data,'$.from')=? AND m.id>? ORDER BY m.id DESC LIMIT ?`,
      )
      .all(conversationId, from, after, limit)
      .reverse()
      .map((row) => this.withUploadPaths(withContext(row)));
  }
  // The user's answer to a message that offered choices, or null. An answer follows its question in the same
  // conversation, so the conversation index bounds the read.
  answerTo(question) {
    const row = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} WHERE json_extract(m.data,'$.conversationId')=? AND m.id>? AND json_extract(m.data,'$.answers')=? ORDER BY m.id LIMIT 1`,
      )
      .get(question.conversationId, question.id, question.id);
    return row ? this.withUploadPaths(withContext(row)) : null;
  }
  message(id) {
    const row = this.db.prepare(`SELECT ${MESSAGE_COLUMNS} WHERE m.id=?`).get(id);
    return row ? this.withUploadPaths(withContext(row)) : null;
  }
  // The full context record of a message, with every state, or null when nobody asked for one. Its `id` is the message
  // ID as text, as the dashboard stream keys its records.
  messageContext(messageId) {
    const row = this.db.prepare('SELECT data FROM message_contexts WHERE message_id=?').get(messageId);
    return row ? parseData(row) : null;
  }
  // The contexts that wait for their agent or are being written, in the order of their messages.
  openContexts() {
    return this.db
      .prepare(
        "SELECT data FROM message_contexts WHERE json_extract(data,'$.status') IN ('pending','running') ORDER BY message_id",
      )
      .all()
      .map(parseData);
  }
  // The contexts that a dashboard holds apart from the messages: those being written, and the failed ones, which stay
  // until the user asks again. A written context is final and reaches a dashboard with its message.
  unwrittenContexts() {
    return this.db
      .prepare(
        "SELECT data FROM message_contexts WHERE json_extract(data,'$.status') IN ('pending','running','failed') ORDER BY message_id",
      )
      .all()
      .map(parseData);
  }
  saveContext(context) {
    if (!CONTEXT_STATUSES.includes(context.status)) throw new Error(`Unknown context status ${context.status}`);
    this.db
      .prepare(
        'INSERT INTO message_contexts (message_id,data) VALUES (?,?) ON CONFLICT(message_id) DO UPDATE SET data=excluded.data',
      )
      .run(context.messageId, JSON.stringify(context));
    this.changed(['contexts', String(context.messageId)]);
    return context;
  }
  // Asks `agentId` for the context of a message. A written context is never asked for again.
  requestContext(messageId, agentId) {
    if (!this.message(messageId)) throw new Error(`Unknown message ${messageId}`);
    if (this.messageContext(messageId)?.status === 'ready') throw new Error(`Message #${messageId} has its context`);
    return this.saveContext({
      id: String(messageId),
      messageId,
      status: 'pending',
      agentId,
      requestedAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
      text: null,
      error: null,
    });
  }
  // Moves an open context on; a context in another state, or asked of another agent since, is left as it is.
  updateContext(messageId, agentId, patch) {
    const context = this.messageContext(messageId);
    if (!context || context.agentId !== agentId || !['pending', 'running'].includes(context.status)) return null;
    return this.saveContext({ ...context, ...patch });
  }
  /**
   * The bytes of a message's picture at `position`, from 1, or null.
   * @param {number} messageId
   * @param {number} position
   * @returns {Buffer | null}
   */
  messageImage(messageId, position) {
    let message;
    try {
      message = this.message(messageId);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
    const image = message?.images?.[position - 1];
    if (image?.unavailable) return null;
    if (image?.key) {
      if (!this.uploads) throw new Error('UploadStore is required to read uploaded images');
      try {
        return this.uploads.readSync(image.key);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    }
    if (image?.path) {
      if (!this.uploads) throw new Error('UploadStore is required to read uploaded images');
      try {
        return this.uploads.readPathSync(image.path);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    }
    const row = this.db
      .prepare('SELECT data FROM message_images WHERE message_id=? AND position=?')
      .get(messageId, position);
    if (!row) return null;
    const data = /** @type {Uint8Array} */ (row.data);
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  /** The page of a message's HTML attachment, or null. @param {number} messageId */
  attachmentHtml(messageId) {
    const row = this.db.prepare('SELECT html FROM attachments WHERE message_id=?').get(messageId);
    return row ? /** @type {string} */ (row.html) : null;
  }
  // The newest message ID of each conversation that has messages. SQLite uses the conversation index only for a
  // conversation given as a parameter, not in a correlated subquery, so each conversation is one lookup.
  lastMessageIds() {
    const newest = this.db.prepare("SELECT MAX(id) AS id FROM messages WHERE json_extract(data,'$.conversationId')=?");
    /** @type {Record<string, number>} */
    const ids = {};
    for (const { id } of this.db.prepare('SELECT id FROM conversations ORDER BY rowid').all()) {
      const last = newest.get(id).id;
      if (last !== null) ids[/** @type {string} */ (id)] = Number(last);
    }
    return ids;
  }
  inbox(id) {
    return this.db
      .prepare(
        'SELECT m.id,m.data,c.data AS context FROM inbox i JOIN messages m ON m.id=i.message_id LEFT JOIN message_contexts c ON c.message_id=m.id WHERE i.agent_id=? AND i.acknowledged=0 ORDER BY i.message_id LIMIT 100',
      )
      .all(id)
      .map((row) => this.withUploadPaths(withContext(row)));
  }
  ack(id, messageId) {
    const result = this.db
      .prepare('UPDATE inbox SET acknowledged=1 WHERE agent_id=? AND message_id=?')
      .run(id, messageId);
    if (!result.changes) throw new Error(`Message ${messageId} is not in @${id}'s inbox`);
    this.changed(['agents', id]);
  }
  // Acknowledges every message a turn covered together with the agent's new state, or none of them.
  completeTurn(id, messageIds, patch) {
    const agent = this.agent(id);
    if (!agent) throw new Error(`Unknown agent @${id}`);
    if (!messageIds.length) throw new Error('A turn covers at least one message');
    const updated = { ...agent, ...patch, updatedAt: new Date().toISOString() };
    delete updated.pending;
    this.db.exec('BEGIN');
    try {
      const acknowledge = this.db.prepare(
        'UPDATE inbox SET acknowledged=1 WHERE agent_id=? AND message_id=? AND acknowledged=0',
      );
      for (const messageId of messageIds)
        if (!acknowledge.run(id, messageId).changes)
          throw new Error(`Message ${messageId} is not pending in @${id}'s inbox`);
      this.db.prepare('UPDATE agents SET data=? WHERE id=?').run(JSON.stringify(updated), id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.changed(['agents', id]);
    return this.agent(id);
  }
  roleFile(name) {
    const row = this.db.prepare('SELECT data FROM role_files WHERE name=?').get(name);
    return row ? parseData(row) : null;
  }
  // Records the file's hash and reports the previous record, or null when this is the first one. Only a changed
  // hash replaces the record, so two turns that see the same change at once report it once.
  observeRoleFile(name, hash) {
    const previous = this.roleFile(name);
    if (previous?.hash === hash) return { changed: false, previous };
    this.db
      .prepare('INSERT INTO role_files (name,data) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data')
      .run(name, JSON.stringify({ hash, seenAt: new Date().toISOString() }));
    return { changed: previous !== null, previous };
  }
  // Puts back the record that an observation replaced, so that the next one reports the change again, unless
  // a later observation has replaced it since.
  restoreRoleFile(name, observedHash, previous) {
    if (this.roleFile(name)?.hash !== observedHash) return;
    if (previous) this.db.prepare('UPDATE role_files SET data=? WHERE name=?').run(JSON.stringify(previous), name);
    else this.db.prepare('DELETE FROM role_files WHERE name=?').run(name);
  }
  close() {
    this.db.close();
  }
}
