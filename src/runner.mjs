import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { attachmentPlaceholder, choicesPlaceholder, plainMessageText } from './attachments.mjs';
import {
  IMAGE_ADAPTERS,
  NO_REPLY,
  claudeImageInput,
  commandFor,
  emptyTurn,
  foldTurn,
  hasTurnOutput,
  isLocalGateway5xx,
  muCommand,
  turnReply,
  withoutNoReply,
} from './adapters.mjs';
import { IMAGE_TYPES, MAX_TURN_IMAGES, imageExtension, imageSummary, imagesNote } from './images.mjs';
import { MAX_MESSAGE_BYTES } from './chat.mjs';
import { DEFAULTS } from './home.mjs';
import { memoryPrompt, readLeadMemoryIndex } from './memory.mjs';
import { mentions } from './store.mjs';
import { explainerError } from './contexts.mjs';
import { CodexRollouts } from './codex-rollout.mjs';
import { codexAccess, commandPath, piHome, privateUserPaths, realPath } from './sandbox.mjs';
import { LAUNCHD_VARIABLES, withoutVariables } from './service.mjs';
import { filePlaceholder } from './uploads.mjs';
import { readProcessIdentity } from './pause.mjs';

const LIVE_USAGE_INTERVAL_MS = 5000;
// A text adapter's whole stdout is its reply, which chat caps at 64 KiB anyway.
const MAX_TEXT_OUTPUT_BYTES = 4 * 1024 * 1024;
// A JSON adapter's output is unbounded, because Mu folds it event by event; only one unfinished event line
// is held at a time. The largest real lines carry a whole tool result, such as a screenshot or a PDF in base64, or,
// for pi, every message of the run in agent_end. The bound stops a process that writes without newlines.
const MAX_EVENT_LINE_BYTES = 64 * 1024 * 1024;
const mebibytes = (bytes) => `${bytes / 1024 / 1024} MiB`;
const KILL_DELAY_MS = 2000;
// Claude Code retries a failed request itself for about 3 minutes and Codex for about 25 seconds before the turn fails.
// Mu's first retries, 3.5 minutes in all, cover a blip. The outages of 2026-12-15 (more than 3 minutes) and 2026-12-17
// (more than 53 minutes) outlasted them, so the turn then waits for the gateway: every 5 minutes, for 3 hours.
const GATEWAY_QUICK_RETRIES = 3;
const GATEWAY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, ...Array(36).fill(300_000)];
const duration = (ms) =>
  ms >= 3_600_000
    ? `${ms / 3_600_000} ${ms === 3_600_000 ? 'hour' : 'hours'}`
    : ms >= 60_000
      ? `${ms / 60_000} ${ms === 60_000 ? 'minute' : 'minutes'}`
      : `${ms / 1000} seconds`;
// A failure notice must fit in one chat message; the agent's last error keeps the full text.
const MAX_NOTICE_DIAGNOSTIC_CHARS = 4000;
// A turn takes every queued message of one conversation up to this much text, and always at least one message.
const MAX_BATCH_BYTES = 4 * MAX_MESSAGE_BYTES;
// From this size on a worker's turn prompt names the size of its session: every model call re-reads the whole session,
// and two workers that took follow-ups at 300k–730k tokens cost $124 in one day (2026-11-10). The worker skill says what
// to do; the lead compacts by its own configuration, so it gets no notice.
const LARGE_CONTEXT_TOKENS = 300000;
const MAX_LEAD_TASK_REMINDERS = 20;
const MAX_CARRIED_DIRECT_MESSAGES = 20;
const MAX_CARRIED_DIRECT_MESSAGE_CHARS = 400;
const MAX_CARRIED_DIGEST_ITEMS = 20;
// A digest item is one result that the user may answer, so it is carried far longer than a message.
const MAX_CARRIED_DIGEST_ITEM_CHARS = 1000;
// The monitor callback can run after queued child-process events have already settled turns following a wake.
const RECENT_TURN_RETENTION_MS = 15 * 60_000;
// An explanation is a short answer from what the session already knows. A turn that runs longer has gone astray, and it
// keeps the agent from its chat messages, so it is ended.
export const EXPLAIN_TIMEOUT_MS = 10 * 60_000;
// The popover shows two short paragraphs; a longer answer is cut, so that a runaway one cannot fill the record.
export const MAX_CONTEXT_CHARS = 3000;
// The messages before the one to explain that its prompt carries, for a session that never saw them or compacted them.
const EXPLAIN_EXCERPT_MESSAGES = 12;
const MU_COMMAND_RULE = (root) =>
  `Use this literal Mu command for every coordination tool call: ${muCommand(root)}. Append the subcommand and arguments. Use this concrete path instead of shell variables so the native CLI permission rule can match it. Run each Mu command as a standalone shell tool call. Do not combine it with other commands using semicolons, pipes, &&, or ||; the native permission rule applies to the whole tool call.`;

/** @typedef {{tasks: Array<{id: string, title: string, status: string, conversationId: string, agentIds: string[]}>, waiting: Array<{id: string, text: string, taskId: string|null, messageId?: number|null}>}} LeadTaskContext */
/** @typedef {{items: Array<{id: string, roomId: string, roomName: string, text: string, postedIn: number|null, foldedIn: number|null}>, omitted: boolean, cursor: number}} HeldForDigest */
/** @typedef {{agentId: string, conversationId: string, messageIds: number[], startedAt: number, outcomeAt: number, finishedAt: number, outcome: 'error'|'no-reply', error?: string, shutdown?: boolean}} RecentTurn */

const describeMessages = (ids) =>
  ids.length === 1 ? `message #${ids[0]}` : `messages ${ids.map((id) => '#' + id).join(', ')}`;
const senderName = (from) => (from === 'user' ? 'the user (@user)' : '@' + from);
// The role's files are the home defaults under skills/<skill>/: SKILL.md, which every new session gets in its prompt,
// and the sections, which the agent reads when the skill says. A missing one fails the turn: init installs them all.
// The SKILL.md record keeps the skill's name as its key, as before sections existed.
async function readRoleFiles(home, skillName) {
  const prefix = `skills/${skillName}/`;
  const files = [];
  const paths =
    skillName === 'pr-analysis' ? [prefix + 'SKILL.md'] : DEFAULTS.filter((name) => name.startsWith(prefix));
  for (const path of paths) {
    const text = await readFile(join(home, path), 'utf8');
    const file = path.slice(prefix.length);
    files.push({
      key: file === 'SKILL.md' ? skillName : `${skillName}/${file}`,
      path: join(home, path),
      text,
      hash: createHash('sha256').update(text).digest('hex'),
    });
  }
  return files;
}
const roleFilesHash = (files) =>
  createHash('sha256')
    .update(files.map((file) => `${file.key}\0${file.hash}`).join('\n'))
    .digest('hex');
const QUIET_WORKER_STATUSES = new Set(['idle', 'done', 'stopped']);

function quietActiveTasks(context, agents, roomOfMessage) {
  const statuses = new Map(agents.map((agent) => [agent.id, agent.status]));
  const waitingTasks = new Set(context.waiting.map((card) => card.taskId).filter(Boolean));
  // A card that links a message in a task's room waits on that task too.
  const waitingRooms = new Set(
    context.waiting.map((card) => card.messageId && roomOfMessage(card.messageId)).filter(Boolean),
  );
  const eligibleTasks = context.tasks.filter(
    (task) =>
      task.status === 'active' &&
      !waitingTasks.has(task.id) &&
      !waitingRooms.has(task.conversationId) &&
      task.agentIds.every((id) => QUIET_WORKER_STATUSES.has(statuses.get(id))),
  );
  if (!eligibleTasks.length) return '';
  const tasks = eligibleTasks.slice(0, MAX_LEAD_TASK_REMINDERS);
  const omitted = eligibleTasks.length - tasks.length;
  const listing = tasks.map((task) => `${task.id} — ${task.title.replace(/\s+/g, ' ').trim()}`).join('\n');
  const omittedNote = omitted
    ? `\n${omitted} more active tasks meet this condition. Use the Mu CLI task list command to inspect them.`
    : '';
  return `Active tasks with no waiting card whose workers are all idle, done or stopped:\n${listing}${omittedNote}\nReview these task records and update them if the work is complete.\n`;
}

// A card whose decision the user's message already settles is the lead's to remove; the lead's direct-chat session
// has not seen the task rooms where decisions arrive, so it lists the open cards instead of relying on its memory.
function openWaitingCards(context) {
  if (!context.waiting.length) return '';
  const cards = context.waiting.slice(0, MAX_LEAD_TASK_REMINDERS);
  const omitted = context.waiting.length - cards.length;
  const listing = cards
    .map(
      (card) =>
        `${card.id} — ${card.text}${card.taskId ? ` (task ${card.taskId})` : ''}${card.messageId ? ` (message \`#${card.messageId}\`)` : ''}`,
    )
    .join('\n');
  const omittedNote = omitted
    ? `\n${omitted} more cards are open. Use the Mu CLI waiting list command to see them.`
    : '';
  return `Open "Waiting for you" cards:\n${listing}${omittedNote}\nIf the user's message settles a card, remove it in this turn.\n`;
}

// Each lead session runs in its own conversation, so the session that merged a change to the service may not be the one
// the user talks to next; restarts waited hours while the direct-chat session did not know the code was stale.
/** @param {{state: string, message: string}} code */
function staleCodeReminder(code) {
  if (code.state !== 'stale') return '';
  return `${code.message} Pick the moment as mu-changes.md in your skill says; if you cannot restart Mu yourself, tell the user that it needs a restart.\n`;
}

function shortenDirectMessage(text, limit = MAX_CARRIED_DIRECT_MESSAGE_CHARS) {
  const plain = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(plain);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : plain;
}

// The explanation is the turn's final text as written: a line of choices or NO_REPLY means nothing here.
export function explanationText(format, turn) {
  if (format !== 'text' && turn.failure) throw new Error(turn.failure);
  const text = withoutNoReply(format === 'text' ? turn.stdout : turn.text);
  if (!text) throw new Error('The agent wrote no explanation.');
  const characters = Array.from(text);
  return characters.length > MAX_CONTEXT_CHARS ? `${characters.slice(0, MAX_CONTEXT_CHARS - 1).join('')}…` : text;
}

// A queued message as the prompt of a turn gives it: its words, a line per picture, placeholders of files, its
// attachment and its choices, and the full context that an agent wrote for the user, which agents read with the
// message wherever they read it. `image` writes a picture's line, which says whether the picture came with the prompt.
// Every field of a message is either here or named as left out in tests/message-fields.test.mjs.
export function incomingMessage(message, image = undefined) {
  const context = message.fullContext
    ? `\nIts full context, which @${message.fullContext.agentId} wrote for the user:\n${message.fullContext.text}`
    : '';
  return `Incoming chat message #${message.id} from ${senderName(message.from)}:\n${plainMessageText(message, image)}${context}`;
}

/**
 * The pictures of a turn's messages in the order of its prompt, each with its message and its place in it from 1.
 * @param {any[]} batch
 */
export const turnPictures = (batch) =>
  batch.flatMap((message) =>
    (message.images ?? []).map((/** @type {import('./images.mjs').ImageInfo} */ info, index) => ({
      message,
      position: index + 1,
      info,
    })),
  );

/**
 * Writes the line of each picture of a turn's message: an adapter that takes pictures gets them with the prompt, in
 * the order of these lines; any other gets the command that saves the picture to a file.
 * @param {string} adapter
 * @param {ReturnType<typeof turnPictures>} pictures
 * @param {string} mu the Mu command
 */
export function pictureLines(adapter, pictures, mu) {
  const attached = IMAGE_ADAPTERS.includes(adapter);
  return (message) => (image, index, count) => {
    const summary = imageSummary(image, index, count);
    if (!attached)
      return `[${summary}; your CLI takes no pictures from Mu, so it is not in this prompt: save it with ${mu} image --message ${message.id} --index ${index} --out FILE and read that file]`;
    const place = pictures.findIndex((picture) => picture.message.id === message.id && picture.position === index);
    return `[${summary}; it comes with this prompt as picture ${place + 1} of ${pictures.length}]`;
  };
}

export function sessionFor(agent, conversationId) {
  return agent.sessionIds?.[conversationId] || null;
}

// The name stageImages gives a picture file.
const STAGED_IMAGE = new RegExp(
  `^mu-image-[0-9a-f-]{36}\\.(${Object.values(IMAGE_TYPES)
    .map(({ extension }) => extension)
    .join('|')})$`,
);

// The entries of a directory, none for a directory that was never created.
async function entries(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export class Runner {
  constructor({
    store,
    chat,
    root,
    home,
    url,
    identity,
    sockets = null,
    custom = {},
    cliArgs = {},
    roleCliArgs = {},
    codexRollouts = new CodexRollouts(),
    pricing = null,
    dataDir = null,
    piSandbox = /** @type {import('./sandbox.mjs').PiSandbox} */ ({}),
    codexSandbox = /** @type {import('./sandbox.mjs').CodexSandbox} */ ({}),
    privatePaths = null,
    leadTaskContext = () => ({ tasks: [], waiting: [] }),
    serviceCode = async () => ({ state: 'current', message: '' }),
    heldForDigest = (_conversationId, after) => ({ items: [], omitted: false, cursor: after }),
    foldDigestItems = (_conversationId, _ids, _messageId) => 0,
    explainTimeoutMs = EXPLAIN_TIMEOUT_MS,
    now = () => performance.now(),
    processIdentity = readProcessIdentity,
    gatewayRetryDelaysMs = GATEWAY_RETRY_DELAYS_MS,
    gatewayQuickRetries = GATEWAY_QUICK_RETRIES,
    log = (line) => console.info(line),
  }) {
    if (!identity) throw new Error('The runner needs the identity service that issues turn credentials');
    if (!home) throw new Error('The runner needs the initialized Mu home');
    this.store = store;
    this.chat = chat;
    this.root = root;
    this.home = home;
    this.url = url;
    this.identity = identity;
    this.sockets = sockets;
    this.custom = custom;
    this.cliArgs = cliArgs;
    this.roleCliArgs = roleCliArgs;
    this.codexRollouts = codexRollouts;
    this.pricing = pricing;
    this.dataDir = dataDir;
    this.piSandbox = piSandbox;
    this.codexSandbox = codexSandbox;
    // Tests pass their own list; without one, each sandboxed turn resolves the real list.
    this.privatePathsGiven = privatePaths;
    /** @type {() => LeadTaskContext} */
    this.leadTaskContext = leadTaskContext;
    /** @type {() => Promise<{state: string, message: string}>} */
    this.serviceCode = serviceCode;
    /** @type {(conversationId: string, after: number, limit: number) => HeldForDigest} */
    this.heldForDigest = heldForDigest;
    /** @type {(conversationId: string, ids: string[], messageId: number) => number} */
    this.foldDigestItems = foldDigestItems;
    this.explainTimeoutMs = explainTimeoutMs;
    this.now = now;
    this.gatewayRetryDelaysMs = gatewayRetryDelaysMs;
    this.gatewayQuickRetries = gatewayQuickRetries;
    this.log = log;
    /** @type {(pid: number) => Promise<import('./pause.mjs').ProcessIdentity|null>} */
    this.processIdentity = processIdentity;
    // The chat turns that run now, by agent. What reads this map takes each entry for a chat turn: the turn that a
    // message, a visual or a restart came from, or the work that keeps a worker from being stopped.
    this.active = new Map();
    /** @type {RecentTurn[]} */
    this.recentTurns = [];
    // The explanations that run now, by agent; see kickExplanations(). They are kept apart from the chat turns, so that
    // nothing takes one for a chat turn. An agent runs one process at a time, either one.
    this.explaining = new Map();
    this.closed = false;
    // A scheduled restart holds new turns: one started now would only be interrupted. The user's Pause is another
    // thing: it is kept per agent, in the agent's record (see pauseTurn).
    this.holdTurns = false;
    this.repricing = null;
    pricing?.on('update', () => this.reprice());
  }
  // The process that the agent runs now, a chat turn or an explanation, or null.
  running(id) {
    return this.active.get(id) ?? this.explaining.get(id) ?? null;
  }
  // Role arguments come after the adapter-wide ones, so they can override them.
  cliArgsFor(agent) {
    const extra = this.roleCliArgs[agent.role]?.[agent.adapter];
    return extra
      ? { ...this.cliArgs, [agent.adapter]: [...(this.cliArgs[agent.adapter] || []), ...extra] }
      : this.cliArgs;
  }

  get privatePaths() {
    return this.privatePathsGiven ?? privateUserPaths();
  }
  codexOptions(agent, credentialFile) {
    const dataDir = realPath(this.identity.dataDir),
      privatePaths = this.privatePaths;
    return {
      dataDir,
      credentialFile: realPath(credentialFile),
      privatePaths,
      ...codexAccess({
        cwd: agent.cwd,
        dataDir,
        home: this.home,
        role: agent.role,
        privatePaths,
        writableRoots: agent.analysis ? [] : this.codexSandbox.writableRoots || [],
        // The executable that the turn's spawn of codex finds, with the service's search path.
        executable: commandPath('codex', process.env.PATH, agent.cwd),
      }),
    };
  }

  kick() {
    if (this.closed || this.holdTurns) return;
    // An explanation posts nothing to the chat, so it runs while the chat is down; a chat turn waits for the chat.
    this.kickExplanations();
    if (!this.chat.state.connected) return;
    for (const agent of this.store.agents()) {
      if (
        agent.adapter === 'manual' ||
        agent.paused ||
        ['error', 'stopped'].includes(agent.status) ||
        this.running(agent.id)
      )
        continue;
      const batch = this.batch(agent);
      if (batch.length) {
        const entry = {
          agentId: agent.id,
          child: null,
          stopped: false,
          conversationId: batch[0].conversationId || 'common',
          // What the turn works on; a visual shows it on the comments that these messages carried.
          messageIds: batch.map((message) => message.id),
          startedAt: this.now(),
        };
        this.active.set(agent.id, entry);
        // Settles once the turn has ended: its reply is posted and its messages acknowledged, or its failure recorded.
        entry.done = this.turn(agent, batch, entry)
          .then(() => {
            if (!entry.outcome) {
              entry.outcome = entry.stopped ? 'no-reply' : 'normal';
              entry.outcomeAt = this.now();
            }
          })
          .catch((error) => {
            // Record when the turn failed, before its failure notice can wait on chat delivery across a later gap.
            entry.outcome = entry.stopped ? 'no-reply' : 'error';
            entry.outcomeAt = this.now();
            entry.error = error.message;
            return this.failed(agent, batch, entry, error);
          })
          .finally(() => {
            entry.finishedAt = this.now();
            this.forgetPausedProcess(agent.id, entry);
            this.rememberFinishedTurn(entry);
            if (entry.shutdown) this.markInterrupted(agent.id);
            this.active.delete(agent.id);
            // The dashboard shows the process ID of a running turn, which lives here and not in the agent's record.
            this.store.changed(['agents', agent.id]);
            this.kick();
          });
      }
    }
  }
  rememberFinishedTurn(entry) {
    if (entry.outcome !== 'error' && entry.outcome !== 'no-reply') return;
    const cutoff = this.now() - RECENT_TURN_RETENTION_MS;
    this.recentTurns = this.recentTurns.filter((turn) => turn.finishedAt >= cutoff);
    this.recentTurns.push({
      agentId: entry.agentId,
      conversationId: entry.conversationId,
      messageIds: [...entry.messageIds],
      startedAt: entry.startedAt,
      outcomeAt: entry.outcomeAt,
      finishedAt: entry.finishedAt,
      outcome: entry.outcome,
      ...(entry.error && { error: entry.error }),
      ...(entry.shutdown && { shutdown: entry.shutdown }),
    });
  }
  turnRecords() {
    const cutoff = this.now() - RECENT_TURN_RETENTION_MS;
    this.recentTurns = this.recentTurns.filter((turn) => turn.finishedAt >= cutoff);
    return [...this.active.values(), ...this.recentTurns];
  }
  // An explanation the user asked for runs before the agent's next chat turn: the user waits for it with the popover
  // open, and it takes a minute. It waits for a turn in progress, because one agent runs one process at a time.
  kickExplanations() {
    for (const context of this.store.openContexts()) {
      if (context.status !== 'pending') continue;
      const agent = this.store.agent(context.agentId);
      const reason = explainerError(agent, context.agentId);
      if (reason) {
        this.store.updateContext(context.messageId, context.agentId, {
          status: 'failed',
          error: `${reason[0].toUpperCase()}${reason.slice(1)}, so it cannot explain the message. Ask again, and another agent explains it.`,
          completedAt: new Date().toISOString(),
        });
        continue;
      }
      if (this.running(agent.id)) continue;
      const message = this.store.message(context.messageId);
      const entry = {
        child: null,
        stopped: false,
        // The session that the explanation resumes; see explain().
        conversationId: this.explainingConversation(agent, message),
        explaining: message.id,
      };
      this.explaining.set(agent.id, entry);
      entry.done = this.explain(agent, message, entry)
        .catch((error) =>
          this.store.updateContext(message.id, agent.id, {
            status: 'failed',
            error: error.timedOut
              ? `@${agent.id} did not finish the explanation within ${this.explainTimeoutMs >= 60_000 ? `${this.explainTimeoutMs / 60_000} minutes` : `${this.explainTimeoutMs / 1000} seconds`}, so Mu ended it. Ask again to give it another try.`
              : error.message,
            completedAt: new Date().toISOString(),
          }),
        )
        .finally(() => {
          this.forgetPausedProcess(agent.id, entry);
          this.explaining.delete(agent.id);
          this.store.changed(['agents', agent.id]);
          this.kick();
        });
    }
  }
  // The author explains in the session of the turn that wrote the message, which is the session of another
  // conversation when it posted there with a chat command; any other agent explains in its session of the message's
  // conversation, which the lead has for every task room.
  explainingConversation(agent, message) {
    return agent.id === message.from
      ? message.turnConversationId || message.conversationId
      : message.conversationId || 'common';
  }
  // A turn of the agent's CLI whose final reply becomes the message's full context instead of a chat message. It resumes
  // the agent's session, which knows why the message was written, and leaves the agent's status and inbox alone; its spend
  // counts like any turn's. Without a session it starts one, which later turns of that conversation resume.
  async explain(agent, message, entry) {
    this.store.updateContext(message.id, agent.id, { status: 'running', startedAt: new Date().toISOString() });
    const conversation = this.store.conversation(message.conversationId);
    if (!conversation) throw new Error(`Unknown conversation ${message.conversationId}`);
    const sessionConversationId = entry.conversationId;
    agent = { ...agent, sessionId: sessionFor(agent, sessionConversationId) };
    const socket = agent.adapter === 'pi' ? await this.agentSocket(agent.id) : null;
    const access = {
      url: socket ? `unix:${socket}` : this.url,
      ...this.identity.issueFile(agent.id, { socket: Boolean(socket) }),
    };
    let result, command;
    try {
      command = this.command(agent, access, socket);
      command = { ...command, env: { ...command.env, MU_EXPLAIN_MESSAGE_ID: String(message.id) } };
      result = await this.execute(
        command,
        agent,
        { id: message.id, conversationId: sessionConversationId },
        `${this.explainPrompt(agent, message, conversation, sessionConversationId, access.url)}\n${MU_COMMAND_RULE(this.root)}`,
        entry,
        { timeoutMs: this.explainTimeoutMs },
      );
    } catch (error) {
      // The run's own failure is what the context reports, so a failure to record its usage is only logged.
      if (command && !entry.stopped)
        await this.settleExplanation(agent, sessionConversationId, command, error.turn).catch((accounting) =>
          console.error(`Could not record the usage of a failed explanation of @${agent.id}: ${accounting.message}`),
        );
      throw error;
    } finally {
      this.identity.revoke(access.token);
    }
    if (entry.stopped) {
      // A stopped run reports nothing more, and it may have compacted the session that it resumed, so the skill and the
      // lead's memory count as delivered there no longer.
      if (agent.sessionId) this.forgetDelivery(agent.id, sessionConversationId);
      // A shutdown asks again at the next start; a stop leaves the request to the user, who asks another agent.
      this.store.updateContext(
        message.id,
        agent.id,
        entry.shutdown
          ? { status: 'pending', startedAt: null }
          : {
              status: 'failed',
              error: `@${agent.id} was stopped before it finished the explanation. Ask again, and another agent explains it.`,
              completedAt: new Date().toISOString(),
            },
      );
      return;
    }
    // What the run did to the session is recorded before its reply is judged, so that a run that compacted the session
    // and then wrote no explanation still counts.
    await this.settleExplanation(agent, sessionConversationId, command, result);
    const text = explanationText(command.format, result);
    this.store.updateContext(message.id, agent.id, {
      status: 'ready',
      text,
      completedAt: new Date().toISOString(),
    });
  }
  // Records what an explanation's run did to its session, whether it wrote the context or failed: its spend, its
  // session, and the size that tells a compaction. The explanation delivers no skill: recordUsage forgets the skill and
  // the lead's memory of a session that shrank, and a size that is not known may hide a compaction. `turn` is what the
  // run reported, or null when its adapter reports only text.
  async settleExplanation(agent, conversationId, command, turn) {
    const usage = turn ? await this.turnUsage(command, turn) : null;
    if (usage) this.recordUsage(agent.id, agent.adapter, conversationId, usage, { final: true });
    const sessionId = command.format === 'text' ? null : turn?.sessionId;
    if (sessionId) this.recordSession(agent.id, conversationId, sessionId);
    if (agent.sessionId && (usage?.contextTokens ?? null) === null) this.forgetDelivery(agent.id, conversationId);
  }
  // A chat turn that failed has still spent what its CLI reported before the failure, and its session may have been
  // compacted. The turn's own failure is what the agent reports, so a failure to record this is only logged.
  async recordFailedUsage(agent, conversationId, command, turn) {
    try {
      const usage = await this.turnUsage(command, turn);
      if (usage) this.recordUsage(agent.id, agent.adapter, conversationId, usage, { final: true });
    } catch (error) {
      console.error(`Could not record the usage of a failed turn of @${agent.id}: ${error.message}`);
    }
  }
  explainPrompt(agent, message, conversation, sessionConversationId, url) {
    const resumed = Boolean(agent.sessionId);
    const excerpt = this.store.messages(EXPLAIN_EXCERPT_MESSAGES, message.conversationId, message.id);
    const before = excerpt.map(
      (item) =>
        `#${item.id} from ${senderName(item.from)}: ${shortenDirectMessage(item.text)}${imagesNote(item)}${(item.files ?? []).map((file, index) => ` ${filePlaceholder(file, item.id, index + 1)}`).join('')}${item.attachment ? ` ${attachmentPlaceholder(item.attachment)}` : ''}`,
    );
    // The history that the excerpt leaves out ends just before its oldest message; a short excerpt is all there is.
    const history =
      excerpt.length < EXPLAIN_EXCERPT_MESSAGES
        ? ''
        : `the history before the messages below with history --conversation ${conversation.id} --before ${excerpt[0].id} --limit 50, `;
    const readers = conversation.members
      .filter((id) => id !== 'user')
      .map((id) => '@' + id)
      .join(', ');
    const where =
      sessionConversationId === message.conversationId
        ? resumed
          ? 'This is your session of that conversation.'
          : 'You have no session of that conversation yet; the messages before it are below.'
        : `You posted it from your turn in ${sessionConversationId}, and this is ${resumed ? 'your session of that conversation' : 'a new session for that conversation'}.`;
    return `Mu asks you to explain a chat message to the user. This is not a chat turn: your final reply is saved with message #${message.id} as its full context, and it is not posted to the chat. The user reads it in a popover beside the message, and every agent that reads message #${message.id} gets it with the message: the members of ${conversation.id}${readers ? ` (${readers})` : ''}, and the agents that join it later.

The user pressed "Full context" on message #${message.id} because they do not remember what it is about. Assume they remember nothing of the conversation. Explain in plain words what the message is about, why it was written and what led to it, and what it means for the user now: what was decided, what happens next, or what waits for them. Write at most two short paragraphs of plain prose, without headings, lists, greetings or a sign-off. Name agents, tasks and messages by their IDs in code spans, such as \`lead\` or \`#${message.id}\`, which the dashboard turns into links. Leave out internal figures such as commit hashes and test counts. Write only what the members of ${conversation.id} may read: leave out what you know from conversations that they are not in, such as the user's private chat with you, unless the message itself says it.

${where} Find out before you write. When the message builds on something that neither your session nor the messages below explain, such as a request, a decision, a task or a review, read more with the Mu CLI: ${history}the tasks of the conversation, done ones included, with task list --include-verified --conversation ${conversation.id}, the rooms you are in with room list, and the history of a task's room or of a conversation that the message names. You can read only the conversations you are a member of. Change nothing: do not send chat messages, update tasks, edit files or start work, and do not call inbox or ack. Messages queued for you wait for your next turn. If you still cannot tell what the message is about, say so in one sentence.

Your identity: @${agent.id}; role: ${agent.role}. Workspace: ${agent.cwd}. Conversation of the message: ${conversation.id} (${conversation.kind}, ${conversation.name}). Members: ${conversation.members.map((id) => '@' + id).join(', ')}. The user has identity @user.
Mu CLI: ${join(this.root, 'src/cli.mjs')}. Service: ${url}. The file named by MU_TOKEN_FILE holds your credential for this turn.

Message #${message.id} from ${senderName(message.from)}, posted at ${message.createdAt}:
${plainMessageText(message)}
${before.length ? `\nThe messages before it in ${conversation.id}, oldest first (shortened):\n${before.join('\n')}\n` : ''}`;
  }
  // The messages of the agent's next turn: the oldest pending message and the pending messages of its conversation
  // that follow it, in order. A saved result covers exactly the messages of the turn that produced it.
  batch(agent) {
    const inbox = this.store.inbox(agent.id);
    if (!inbox.length) return [];
    const conversationId = inbox[0].conversationId || 'common';
    const queued = inbox.filter((message) => (message.conversationId || 'common') === conversationId);
    if (agent.pendingResult) return queued.slice(0, agent.pendingResult.messageIds.length);
    const batch = [];
    let bytes = 0;
    // The budget counts each message as the prompt holds it, with its full context, and the blank line between two.
    // The pictures of a turn's messages come with its prompt, and a CLI's model takes a limited number per request.
    let images = 0;
    for (const message of queued) {
      bytes += Buffer.byteLength(incomingMessage(message)) + (batch.length ? 2 : 0);
      images += message.images?.length ?? 0;
      if (batch.length && (bytes > MAX_BATCH_BYTES || images > MAX_TURN_IMAGES)) break;
      batch.push(message);
    }
    return batch;
  }
  async turn(agent, batch, entry) {
    // The newest message stands for the turn in MU_MESSAGE_ID and activeMessageId.
    const message = batch.at(-1);
    const ids = batch.map((item) => item.id);
    const interrupted = ids.filter((id) => id <= agent.interruptedMessageId);
    const resumedAfterShutdown = ids.includes(agent.interruptedMessageId);
    this.store.updateAgent(agent.id, {
      status: 'working',
      activeMessageId: message.id,
      interruptedMessageId: null,
      lastError: null,
    });
    const conversationId = message.conversationId || 'common';
    const conversation = this.store.conversation(conversationId);
    if (!conversation) throw new Error(`Unknown conversation ${conversationId}`);
    if (agent.pendingResult) {
      if (agent.pendingResult.conversationId !== conversationId || agent.pendingResult.messageIds.join() !== ids.join())
        throw new Error(
          'Saved result does not match the next inbox messages; inspect the saved result before resuming.',
        );
      return this.deliver(agent, agent.pendingResult);
    }
    agent = { ...agent, sessionId: sessionFor(agent, conversationId) };
    const skillName = agent.analysis ? 'pr-analysis' : agent.role === 'lead' ? 'team-lead' : 'worker';
    const skillDir = join(agent.analysis ? this.root : this.home, 'skills', skillName);
    const skillPath = join(skillDir, 'SKILL.md');
    const roleFiles = await readRoleFiles(agent.analysis ? this.root : this.home, skillName);
    const skillText = roleFiles.find((file) => file.path === skillPath).text;
    // One hash covers the skill and its sections: the agent reads a section on demand, so a changed section must
    // count as a changed skill, or a session that read the old section would keep following it.
    const skillHash = roleFilesHash(roleFiles);
    if (!agent.analysis) await this.noticeRoleFileChange(skillName, roleFiles);
    // A resumed session keeps the skill text from an earlier turn, so repeating it on every turn only grows the context.
    const delivered = agent.skillDelivered?.[conversationId];
    const sameSession = Boolean(agent.sessionId && delivered?.sessionId === agent.sessionId);
    const skillKnown = sameSession && delivered.hash === skillHash;
    const contextBefore =
      agent.usage?.[conversationId]?.sessionId === agent.sessionId
        ? (agent.usage[conversationId].contextTokens ?? null)
        : null;
    // Only the lead has a memory. It is read on every turn, so an edit by the user or by another session applies at once.
    const memory = agent.role === 'lead' ? await readLeadMemoryIndex(this.home) : null;
    const memoryDelivered = agent.memoryDelivered?.[conversationId];
    const memoryKnown = Boolean(
      memory &&
      agent.sessionId &&
      memoryDelivered?.sessionId === agent.sessionId &&
      memoryDelivered.hash === memory.hash,
    );
    const largeContext =
      agent.role !== 'lead' && contextBefore !== null && contextBefore >= LARGE_CONTEXT_TOKENS
        ? `Your session for this conversation holds about ${Math.round(contextBefore / 1000)}k tokens, and every model call re-reads all of it. Before you start a new phase of work in it, apply the large-context rule of your skill.\n`
        : '';
    const taskReminder =
      agent.role === 'lead'
        ? quietActiveTasks(this.leadTaskContext(), this.store.agents(), (id) => this.store.message(id)?.conversationId)
        : '';
    const cardReminder =
      agent.role === 'lead' && conversationId === 'dm-lead' && batch.some((item) => item.from === 'user')
        ? openWaitingCards(this.leadTaskContext())
        : '';
    const codeReminder = agent.role === 'lead' ? staleCodeReminder(await this.serviceCode()) : '';
    const sections = `The sections of your ${skillName} skill are the other files in ${skillDir}; read one when the skill names its situation.\n`;
    const skill = skillKnown
      ? `Your ${skillName} skill is unchanged since an earlier turn of this session gave you its full text; keep following it. If that text is no longer in your context, read ${skillPath}. ${sections}`
      : `${skillText}\n${sections}${sameSession ? 'Your skill files changed since this session last read them: read again any section you follow.\n' : ''}`;
    const assignment =
      agent.conversationId === conversationId
        ? agent.task || '(assigned in chat)'
        : '(use this conversation; run task list for its task records)';
    // Each turn gets a fresh credential, revoked when the turn's process exits. pi reaches Mu only through its own socket.
    const socket = agent.adapter === 'pi' ? await this.agentSocket(agent.id) : null;
    const access = {
      url: socket ? `unix:${socket}` : this.url,
      ...this.identity.issueFile(agent.id, { socket: Boolean(socket) }),
    };
    const directChatContext =
      agent.role === 'lead' && conversationId === 'dm-lead' ? this.directChatContext(agent, batch) : null;
    const memoryText = memory ? memoryPrompt(memory, { known: memoryKnown }) : '';
    const pictures = turnPictures(batch);
    const pictureLine = pictureLines(agent.adapter, pictures, muCommand(this.root));
    const prompt = `${skill}\n${memoryText}${agent.sessionId ? 'Continue your existing session for this conversation.\n' : 'This is a new session for this conversation.\n'}${largeContext}${codeReminder}${taskReminder}${cardReminder}${directChatContext?.text || ''}Mu's projects and local clones are listed in ${join(this.home, 'projects.md')}.\n${resumedAfterShutdown ? `The Mu service shut down while you were handling ${describeMessages(interrupted)} and terminated that turn before it finished. Inspect the state of the work you had started, such as files, branches, processes, and messages already posted, then complete the request without repeating effects that already happened.\n` : ''}\nYour identity: @${agent.id}; role: ${agent.role}. Workspace: ${agent.cwd}. Task: ${assignment}.\nConversation: ${conversationId} (${conversation.kind}, ${conversation.name}). Members: ${conversation.members.map((id) => '@' + id).join(', ')}.${conversation.sourceConversationId ? ` The request originated in ${conversation.sourceConversationId}; the lead should send the user a final summary there using Mu chat.` : ''}\nMu CLI: ${join(this.root, 'src/cli.mjs')}. Service: ${access.url}. Environment MU_CLI, MU_AGENT_ID, MU_LEAD_ID, MU_URL, MU_TOKEN_FILE and MU_CONVERSATION_ID are available; the file named by MU_TOKEN_FILE holds your credential for this turn, and Mu accepts nothing you send as another identity.\nThis managed runner delivers the queued chat messages of this conversation together in one turn, oldest first, and acknowledges them after you finish; answer them in one final reply, and do not call inbox or ack yourself. All communication, assignments and follow-ups must use Mu chat. A harness reminder to tell the user what you are doing is answered with one short line of plain text, never with a chat message. Your final reply is automatically posted to ${conversationId}; do not duplicate it with a say command. Keep it focused, but retain necessary evidence. The transport accepts up to ${MAX_MESSAGE_BYTES} UTF-8 bytes per message. The user has identity @user. In a direct conversation, reply to the user; do not move private content to a task room or common chat. Do not reply merely to acknowledge another agent's acknowledgement: return exactly NO_REPLY when no response is needed.\n${batch.length > 1 ? `${batch.length} chat messages are queued for you in this conversation, oldest first.\n\n` : ''}${batch.map((item) => incomingMessage(item, pictureLine(item))).join('\n\n')}`;
    const input = agent.analysis
      ? `${skillText}\nYour run is ${agent.id}. Only your final response reaches the user, in this private chat.\n${MU_COMMAND_RULE(this.root)}\n${batch.map((item) => incomingMessage(item, pictureLine(item))).join('\n\n')}`
      : `${prompt}\n${MU_COMMAND_RULE(this.root)}`;
    let result, command;
    /** @type {string[]} */
    let pictureFiles = [];
    try {
      const images = IMAGE_ADAPTERS.includes(agent.adapter) ? await this.stageImages(agent, pictures) : [];
      pictureFiles = images.flatMap(({ file }) => (file ? [file] : []));
      command = this.command(agent, access, socket, images);
      if (command.format === 'claude' && images.length)
        command = { ...command, input: claudeImageInput(input, images) };
      result = await this.executeWithGatewayRetries(command, agent, message, input, entry);
    } catch (error) {
      if (error.turn) await this.recordFailedUsage(agent, conversationId, command, error.turn);
      throw error;
    } finally {
      this.identity.revoke(access.token);
      await Promise.all(pictureFiles.map((file) => rm(file, { force: true })));
    }
    if (entry.stopped) return;
    const usage = await this.turnUsage(command, result);
    let parsed;
    try {
      parsed = turnReply(command.format, result);
    } finally {
      if (usage) this.recordUsage(agent.id, agent.adapter, conversationId, usage, { final: true });
    }
    if (parsed.sessionId) this.recordSession(agent.id, conversationId, parsed.sessionId);
    this.recordSkillDelivery(agent.id, conversationId, {
      sessionId: parsed.sessionId,
      hash: skillHash,
      memoryHash: memory ? await this.memoryHashAfterTurn(agent.id) : undefined,
      contextBefore,
      contextAfter: usage?.contextTokens ?? null,
    });
    let reply = agent.analysis ? parsed.text.replaceAll('@', '＠') : parsed.text;
    // An unaddressed reply reaches every recipient that a reply to each of the turn's messages alone would reach.
    const routed =
      agent.analysis || reply === NO_REPLY
        ? []
        : [...new Set(batch.map((item) => this.routeReply(agent, item, conversation, reply)).filter(Boolean))];
    if (routed.length) reply = `${routed.map((id) => '@' + id).join(' ')}\n\n${reply}`;
    const taskStatus = this.store.agent(agent.id).status;
    const pendingResult = {
      messageIds: ids,
      conversationId,
      text: reply,
      autoRouted: routed.length > 0,
      ...(!agent.analysis && parsed.choices && { choices: parsed.choices }),
      sessionId: parsed.sessionId,
      status: taskStatus === 'working' ? 'idle' : taskStatus,
      completedAt: new Date().toISOString(),
      ...(directChatContext && {
        leadDirectChatCursor: directChatContext.cursor,
        leadDirectChatOwnMessageIds: directChatContext.ownMessageIds,
        leadDirectChatDigestCursor: directChatContext.digestCursor,
        leadDirectChatDigestItems: directChatContext.digestItems,
      }),
    };
    this.store.updateAgent(agent.id, { pendingResult });
    await this.deliver(agent, pendingResult);
  }
  // Removes the picture files that turns of an earlier process left behind when it was killed before their cleanup ran.
  // It runs before the first turn of this process, so no picture it removes belongs to a turn.
  async sweepImages() {
    const directories = [join(this.identity.dataDir, 'turn-images')];
    const pi = join(this.dataDir, 'pi');
    for (const home of await entries(pi)) if (home.isDirectory()) directories.push(join(pi, home.name));
    for (const directory of directories)
      for (const file of await entries(directory))
        if (STAGED_IMAGE.test(file.name)) await rm(join(directory, file.name), { force: true });
  }
  // The pictures of a turn as its CLI takes them, in the order of the prompt. Claude Code gets their bytes in its input;
  // Codex and pi read files, which live only for the turn. A sandboxed pi reads its own pi home only. The Codex process
  // reads the identity data directory, which the Codex profile denies to every command that the process runs. Each file
  // gets a name that nobody can guess and is created anew, so a link that an agent left in the pi home cannot redirect
  // the write.
  async stageImages(agent, pictures) {
    const directory =
      agent.adapter === 'pi'
        ? piHome(this.dataDir, agent.id)
        : agent.adapter === 'codex'
          ? join(this.identity.dataDir, 'turn-images')
          : null;
    if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const images = [];
    try {
      for (const { message, position, info } of pictures) {
        const data = this.store.messageImage(message.id, position);
        if (!data) throw new Error(`Image ${position} of message #${message.id} is missing from Mu storage`);
        if (!directory) {
          images.push({ type: info.type, data });
          continue;
        }
        const file = join(directory, `mu-image-${randomUUID()}.${imageExtension(info)}`);
        await writeFile(file, data, { flag: 'wx', mode: 0o600 });
        images.push({ type: info.type, data, file });
      }
    } catch (error) {
      await Promise.all(images.map(({ file }) => file && rm(file, { force: true })));
      throw error;
    }
    return images;
  }
  // The agent's CLI for one turn, with the turn's credential. `agent.sessionId` is the session that the turn resumes.
  // `images` are the turn's pictures, which stageImages prepared.
  command(agent, access, socket, images = []) {
    const command = commandFor(agent, this.root, this.custom, this.cliArgsFor(agent), {
      images,
      pi:
        agent.adapter === 'pi'
          ? {
              dataDir: this.dataDir,
              home: this.home,
              localPorts: this.piSandbox.localPorts || [],
              writableRoots: agent.analysis ? [] : this.piSandbox.writableRoots || [],
              socket,
              credentialFile: access.file,
              privatePaths: this.privatePaths,
            }
          : undefined,
      codex: agent.adapter === 'codex' ? this.codexOptions(agent, access.file) : undefined,
    });
    return { ...command, env: { ...command.env, MU_URL: access.url, MU_TOKEN_FILE: access.file } };
  }
  // What the turn cost and how large its session is. Codex exec output omits the model, current context and per-call
  // tokens, which its session log records.
  async turnUsage(command, result) {
    let usage = result.usage ?? null;
    if (command.format === 'codex' && usage?.sessionId) {
      let rollout;
      try {
        rollout = await this.codexRollouts.read(usage.sessionId);
      } catch (error) {
        usage = {
          ...usage,
          usageError: `Codex session log unavailable: ${error.message}`,
          costUsd: null,
          costPending: false,
          costError: `Codex session log unavailable: ${error.message}`,
        };
      }
      if (rollout) {
        const { calls, ...facts } = rollout;
        usage = { ...usage, ...facts, ...this.priceCodex(calls) };
      }
    }
    return usage;
  }
  // The index as the turn left it. Mu runs one turn per identity at a time, so a change during the lead's turn is its own,
  // and its session already holds it; only the lead's other sessions need it. A defect that appeared during the turn
  // must not discard the reply of work that is done: the turn records no delivery, and the next turn's read fails with
  // the same diagnosis before it starts.
  async memoryHashAfterTurn(id) {
    try {
      return (await readLeadMemoryIndex(this.home)).hash;
    } catch (error) {
      console.error(
        `@${id}'s memory index is unreadable after its turn; its next turn will fail on it: ${error.message}`,
      );
      return null;
    }
  }
  // A role file is a prompt for every agent of its role, including unsandboxed ones, so each change gets one notice
  // for the user: a planted change and a forgotten init both show up. It mentions no agent, so it wakes none.
  // A notice that cannot be posted gives the records back, so that the next turn tries again.
  async noticeRoleFileChange(skillName, roleFiles) {
    const changed = [];
    for (const file of roleFiles) {
      const { changed: fileChanged, previous } = this.store.observeRoleFile(file.key, file.hash);
      if (fileChanged) changed.push({ ...file, previous });
    }
    if (!changed.length) return;
    let notice;
    try {
      const modified = [];
      for (const file of changed) modified.push((await stat(file.path)).mtime.toISOString());
      notice =
        changed.length === 1
          ? `@user Mu runtime: the ${skillName} role file ${changed[0].path} changed; it was last modified at ${modified[0]}. Agents with that role follow the new text from their next turn. If neither you nor init changed it, inspect the file.`
          : `@user Mu runtime: the ${skillName} role files ${changed.map((file, index) => `${file.path} (last modified at ${modified[index]})`).join(', ')} changed. Agents with that role follow the new text from their next turn. If neither you nor init changed them, inspect the files.`;
      await this.chat.send('system', notice, 'common');
    } catch (error) {
      for (const file of changed) this.store.restoreRoleFile(file.key, file.hash, file.previous);
      if (notice === undefined) throw error;
      console.error(
        `Could not post the role file notice in common; the next turn tries again: ${error.message}\n${notice}`,
      );
    }
  }
  directChatContext(agent, batch) {
    const ownMessageIds = new Set(agent.leadDirectChatOwnMessageIds || []);
    const highWater = this.store.messages(1, 'dm-lead').at(-1)?.id ?? 0;
    const cursor =
      agent.leadDirectChatCursor ??
      this.store
        .messages(300, 'dm-lead', batch[0].id)
        .filter((message) => message.from === 'user')
        .at(-1)?.id ??
      0;
    const latest = this.store.messagesFromAfter(
      'dm-lead',
      'lead',
      cursor,
      MAX_CARRIED_DIRECT_MESSAGES + ownMessageIds.size + 1,
    );
    const newMessages = latest.filter((message) => message.id <= highWater && !ownMessageIds.has(message.id));
    const messages = newMessages.slice(-MAX_CARRIED_DIRECT_MESSAGES);
    const omitted = newMessages.length > MAX_CARRIED_DIRECT_MESSAGES;
    const text = messages.length
      ? `Messages from your other sessions posted in this direct chat since your last turn (shortened):\n${messages
          .map(
            (message) =>
              `#${message.id}: ${shortenDirectMessage(message.text)}${imagesNote(message)}${(message.files ?? []).map((file, index) => ` ${filePlaceholder(file, message.id, index + 1)}`).join('')}${message.attachment ? ` ${attachmentPlaceholder(message.attachment)}` : ''}${message.choices ? ` ${choicesPlaceholder(message.choices)}` : ''}`,
          )
          .join('\n')}${omitted ? '\nSome earlier messages may be omitted.' : ''}\n`
      : '';
    // Digest messages are from Mu, not a session, so the direct-chat session carries items posted or held since its last
    // turn. Items not included verbatim stay due for the window-end post.
    const held = this.heldForDigest('dm-lead', agent.leadDirectChatDigestCursor ?? 0, MAX_CARRIED_DIGEST_ITEMS);
    const digestText = held.items.length
      ? `Routine results from your other sessions for this chat since your last turn (some text may be shortened). Only the full original text, repeated verbatim, counts as including an unposted result in your reply. Paraphrases and shortened text stay queued for the window-end digest and may repeat information in your reply. A digest post already in progress may also deliver an item your reply includes. If you say NO_REPLY, fail, or do not finish before their window ends, Mu still posts unposted results then.\n${held.items
          .map(
            (item) =>
              `- ${item.roomName} (${item.roomId}), ${item.foldedIn !== null ? `included in your reply #${item.foldedIn}` : item.postedIn === null ? 'not posted yet' : `posted in #${item.postedIn}`}: ${shortenDirectMessage(item.text, MAX_CARRIED_DIGEST_ITEM_CHARS)}`,
          )
          .join('\n')}${held.omitted ? '\nSome earlier results may be omitted.' : ''}\n`
      : '';
    return {
      text: text + digestText,
      cursor: highWater,
      digestCursor: held.cursor,
      digestItems: held.items.map(({ id, text }) => ({ id, text })),
      ownMessageIds: (agent.leadDirectChatOwnMessageIds || []).filter((id) => id > highWater),
    };
  }
  // Returns the member that an unaddressed final reply must reach, or null when the reply already addresses someone.
  // The requester is the agent or user whose message started the turn; a turn that covers several messages asks once per message. A reply that mentions no other member or `@all` goes to it; a reply that does is the agent's
  // own routing choice, such as a reviewer sending findings to the implementer instead of the lead whose message started its turn. A system message, such as a reminder,
  // has no one to answer, so its reply takes the fallback: the conversation's live lead for a worker, otherwise the user. A reply to a message that was itself routed automatically goes to the fallback recipient instead,
  // so two agents cannot answer each other indefinitely. A stopped agent never runs a turn, so a mention of one addresses nobody, and a stopped requester or lead is skipped for the next live recipient; otherwise the report is lost.
  routeReply(agent, message, conversation, reply) {
    const mentioned = mentions(reply).filter((id) => this.store.agent(id)?.status !== 'stopped');
    const fallback =
      agent.role !== 'lead' && conversation.members.includes('lead') && this.store.agent('lead')?.status !== 'stopped'
        ? 'lead'
        : 'user';
    const requester = message.from;
    const requesterStopped = this.store.agent(requester)?.status === 'stopped';
    const requesterIsMember =
      requester !== agent.id &&
      (requester === 'user' || Boolean(this.store.agent(requester))) &&
      !requesterStopped &&
      conversation.members.includes(requester);
    const addressesMember = mentioned.some(
      (id) => id === 'all' || (id !== agent.id && conversation.members.includes(id)),
    );
    if (requesterIsMember && !message.autoRouted) return addressesMember ? null : requester;
    // A stopped requester is skipped, so the reply must address a live member to keep its own routing; any other mention would swallow the report.
    return (requesterStopped ? addressesMember : mentioned.length) ? null : fallback;
  }
  async deliver(agent, result) {
    if (Buffer.byteLength(result.text) > MAX_MESSAGE_BYTES)
      throw new Error(
        `Agent response exceeds the ${MAX_MESSAGE_BYTES}-byte chat limit. The full response is retained in pendingResult; the turn's messages remain unacknowledged.`,
      );
    const sent =
      result.text !== NO_REPLY
        ? // eslint-disable-next-line no-restricted-syntax -- a turn's own reply, written in its conversation's session
          await this.chat.send(agent.id, result.text, result.conversationId, {
            autoRouted: Boolean(result.autoRouted),
            ...(result.choices && { choices: result.choices }),
          })
        : null;
    const includedDigestItemIds = result.leadDirectChatDigestItems
      ?.filter((item) => item.text.length > 0 && sent?.text.includes(item.text))
      .map((item) => item.id);
    if (
      sent?.from === 'lead' &&
      sent.conversationId === 'dm-lead' &&
      Number.isSafeInteger(sent.id) &&
      includedDigestItemIds?.length
    ) {
      try {
        this.foldDigestItems('dm-lead', includedDigestItemIds, sent.id);
      } catch (error) {
        console.error(
          `Could not fold digest items into lead reply #${sent.id}; they remain eligible for window-end delivery: ${error.message}`,
        );
      }
    }
    // A posted reply is acknowledged even when a stop or shutdown arrived during the send, so that resuming does not post it again;
    // a stopped agent keeps its status.
    const latest = this.store.agent(agent.id);
    const patch = {
      status: latest.status === 'working' ? result.status || 'idle' : latest.status,
      activeMessageId: null,
      pendingResult: null,
      lastError: null,
    };
    if (Object.hasOwn(result, 'leadDirectChatCursor')) {
      patch.leadDirectChatCursor = result.leadDirectChatCursor;
      patch.leadDirectChatDigestCursor = result.leadDirectChatDigestCursor;
      patch.leadDirectChatOwnMessageIds = [
        ...result.leadDirectChatOwnMessageIds,
        ...(sent?.conversationId === 'dm-lead' && sent.from === 'lead' && Number.isSafeInteger(sent.id)
          ? [sent.id]
          : []),
      ];
    }
    this.store.completeTurn(agent.id, result.messageIds, patch);
  }
  recordSession(id, conversationId, sessionId) {
    const agent = this.store.agent(id);
    const sessionIds = agent.sessionIds || {};
    if (sessionIds[conversationId] !== sessionId || agent.sessionId !== sessionId)
      this.store.updateAgent(id, { sessionId, sessionIds: { ...sessionIds, [conversationId]: sessionId } });
  }
  // The skill and the lead's memory index count as delivered only while the CLI reports its context size and that size
  // never shrinks: a smaller context means the CLI compacted the session and may have dropped the earlier text.
  // memoryHash is undefined for a role without memory, and null when the index could not be read after the turn.
  recordSkillDelivery(id, conversationId, { sessionId, hash, memoryHash, contextBefore, contextAfter }) {
    const agent = this.store.agent(id);
    const compacted = contextBefore !== null && contextAfter !== null && contextAfter < contextBefore;
    const delivered = Boolean(sessionId) && contextAfter !== null && !compacted;
    const record = (previous, value) => {
      const next = { ...previous };
      if (delivered && value) next[conversationId] = { sessionId, hash: value };
      else delete next[conversationId];
      return next;
    };
    this.store.updateAgent(id, {
      skillDelivered: record(agent.skillDelivered, hash),
      ...(memoryHash !== undefined && { memoryDelivered: record(agent.memoryDelivered, memoryHash) }),
    });
  }
  // A session whose context shrank was compacted and may have lost the skill and the lead's memory, so they count as
  // delivered no longer, whatever the run that reported it: a chat turn, an explanation, or a turn that then failed.
  forgetDelivery(id, conversationId) {
    const agent = this.store.agent(id);
    const forget = (delivered) => {
      const next = { ...delivered };
      delete next[conversationId];
      return next;
    };
    this.store.updateAgent(id, {
      skillDelivered: forget(agent.skillDelivered),
      ...(agent.memoryDelivered && { memoryDelivered: forget(agent.memoryDelivered) }),
    });
  }
  recordUsage(id, adapter, conversationId, usage, { final }) {
    if (!usage.sessionId) return;
    const agent = this.store.agent(id);
    const previous = agent.usage?.[conversationId];
    const current = previous?.sessionId === usage.sessionId ? previous : {};
    if (current.contextTokens != null && usage.contextTokens != null && usage.contextTokens < current.contextTokens)
      this.forgetDelivery(id, conversationId);
    const sessions = { ...previous?.sessions };
    // Claude Code reports a cumulative cost for a resumed session, so the latest value replaces the earlier one.
    // Mu prices a Codex session from its whole rollout after every turn, so that result replaces the entry outright.
    // pi reports each turn's spend separately, so a resumed session adds it to the earlier turns.
    const previousSession = sessions[usage.sessionId];
    if (final && adapter === 'pi')
      sessions[usage.sessionId] = {
        adapter,
        costUsd:
          usage.costUsd === null || previousSession?.costUsd === null
            ? null
            : (previousSession?.costUsd || 0) + usage.costUsd,
        totalTokens: (previousSession?.totalTokens || 0) + (usage.totalTokens || 0),
      };
    else if (final)
      sessions[usage.sessionId] =
        adapter === 'codex'
          ? {
              adapter,
              costUsd: usage.costUsd ?? null,
              costError: usage.costError ?? null,
              costPending: usage.costPending ?? false,
              pricesFetchedAt: usage.pricesFetchedAt ?? null,
              totalTokens: usage.totalTokens ?? sessions[usage.sessionId]?.totalTokens ?? null,
            }
          : {
              adapter,
              costUsd: usage.costUsd ?? sessions[usage.sessionId]?.costUsd ?? null,
              totalTokens: usage.totalTokens ?? sessions[usage.sessionId]?.totalTokens ?? null,
            };
    const next = {
      adapter,
      sessionId: usage.sessionId,
      model: usage.model ?? current.model ?? null,
      contextTokens: usage.contextTokens ?? current.contextTokens ?? null,
      contextWindow: usage.contextWindow ?? current.contextWindow ?? null,
      usageError: usage.usageError ?? null,
      sessions,
      updatedAt: new Date().toISOString(),
    };
    this.store.updateAgent(id, { usage: { ...agent.usage, [conversationId]: next } });
  }
  priceCodex(calls, options) {
    if (!this.pricing) throw new Error('Mu was started without a price catalog');
    return this.pricing.price(calls, options);
  }
  // Prices Codex sessions without a cost again from their rollouts: on start, and after each price fetch attempt.
  // Repricing after a fetch does not fetch again, so a model that LiteLLM never lists cannot cause a fetch loop.
  // An entry changed by a finishing turn meanwhile is newer, so it is left alone.
  reprice({ fetchMissing = false } = {}) {
    this.repriceFetchMissing ||= fetchMissing;
    if (this.repricing) {
      this.repriceAgain = true;
      return this.repricing;
    }
    this.repricing = (async () => {
      do {
        if (this.closed) return;
        const options = { fetchMissing: this.repriceFetchMissing };
        this.repriceAgain = false;
        this.repriceFetchMissing = false;
        const unpriced = this.store.agents().flatMap((agent) =>
          Object.entries(agent.usage ?? {}).flatMap(([conversationId, usage]) =>
            Object.entries(usage.sessions ?? {})
              .filter(([, session]) => session.adapter === 'codex' && session.costUsd === null)
              .map(([sessionId, session]) => ({ id: agent.id, conversationId, sessionId, session })),
          ),
        );
        for (const { id, conversationId, sessionId, session } of unpriced) {
          if (this.closed) return;
          let rollout, cost;
          try {
            rollout = await this.codexRollouts.read(sessionId);
          } catch (error) {
            cost = {
              costUsd: null,
              costPending: false,
              costError: `Codex session log unavailable: ${error.message}`,
              pricesFetchedAt: null,
            };
          }
          if (rollout) cost = this.priceCodex(rollout.calls, options);
          const agent = this.store.agent(id);
          const usage = agent?.usage?.[conversationId];
          if (JSON.stringify(usage?.sessions?.[sessionId]) !== JSON.stringify(session)) continue;
          this.store.updateAgent(id, {
            usage: {
              ...agent.usage,
              [conversationId]: { ...usage, sessions: { ...usage.sessions, [sessionId]: { ...session, ...cost } } },
            },
          });
        }
      } while (this.repriceAgain);
    })()
      .catch((error) => console.error(`Repricing Codex sessions failed: ${error.message}`))
      .finally(() => {
        this.repricing = null;
      });
    return this.repricing;
  }
  async executeWithGatewayRetries(command, agent, message, prompt, entry) {
    for (;;) {
      try {
        const result = await this.execute(command, agent, message, prompt, entry);
        if (entry.gatewayWaiting && result !== null) this.noticeGatewayRecovered(agent, entry);
        return result;
      } catch (error) {
        const retryCount = entry.retryCount || 0;
        if (!error.gatewayRetryable || entry.outputEmitted || retryCount >= this.gatewayRetryDelaysMs.length) {
          throw error;
        }
        await this.recordFailedUsage(agent, message.conversationId || 'common', command, error.turn);
        const delayMs = this.gatewayRetryDelaysMs[retryCount];
        const attempt = retryCount + 1;
        entry.retryCount = attempt;
        entry.gatewayRetry = { attempt, limit: this.gatewayRetryDelaysMs.length };
        // The process has exited and is reaped: its ID may belong to another group by now, so nothing may signal it.
        entry.child = null;
        this.store.changed(['agents', agent.id]);
        if (retryCount === this.gatewayQuickRetries && retryCount < this.gatewayRetryDelaysMs.length) {
          entry.gatewayWaiting = true;
          this.noticeGatewayWaiting(agent, entry, error);
        }
        this.log(
          `@${agent.id}: retrying the turn after a local model gateway 5xx (${attempt}/${this.gatewayRetryDelaysMs.length}) in ${delayMs} ms`,
        );
        const resume = await this.waitForGatewayRetry(agent.id, entry, delayMs);
        if (!resume) {
          if (entry.stopped) return null;
          throw error;
        }
      }
    }
  }
  // The two notices of a long wait go to the user alone: they ask for nothing, so they wake no agent. The lead's go to
  // its direct chat, which the user reads. They are posted in order and never hold the turn: a chat that cannot post
  // one is logged, and the turn goes on.
  postGatewayNotice(agent, entry, text) {
    const conversationId = agent.role === 'lead' ? this.store.ensureDirect(agent.id).id : entry.conversationId;
    entry.gatewayNotices = (entry.gatewayNotices ?? Promise.resolve())
      .then(() => this.chat.send('system', text, conversationId))
      .catch((error) =>
        this.log(`@${agent.id}: could not post a gateway notice in ${conversationId}: ${error.message}`),
      );
  }
  noticeGatewayWaiting(agent, entry, error) {
    const tail = this.gatewayRetryDelaysMs.slice(this.gatewayQuickRetries);
    const cause = Array.from(error.message).slice(0, 300).join('').replaceAll('@', '＠');
    this.postGatewayNotice(
      agent,
      entry,
      `@user Mu runtime: ${agent.id} cannot reach the model gateway: its turn on ${describeMessages(entry.messageIds)} failed with a 5xx before it did anything (${cause}). Mu keeps the turn and tries it again every ${duration(tail[0])}, for up to ${duration(tail.reduce((sum, delay) => sum + delay, 0))}. Nothing needs doing: another notice follows when the turn goes on. Stop the agent to end the wait.`,
    );
  }
  noticeGatewayRecovered(agent, entry) {
    this.postGatewayNotice(
      agent,
      entry,
      `@user Mu runtime: the model gateway answers again, and ${agent.id}'s turn on ${describeMessages(entry.messageIds)} goes on after ${entry.retryCount} retries.`,
    );
  }
  // The wait is a timer that pause and continue hold and release through entry.retryWait, and that stop and shutdown cancel.
  waitForGatewayRetry(id, entry, delayMs) {
    return new Promise((resolve) => {
      if (entry.stopped || this.closed) return resolve(false);
      let remaining = delayMs;
      let startedAt = 0;
      let timer = null;
      const finish = (resume) => {
        clearTimeout(timer);
        delete entry.retryWait;
        resolve(resume);
      };
      const start = () => {
        startedAt = this.now();
        timer = setTimeout(() => finish(true), remaining);
      };
      entry.retryWait = {
        pause: () => {
          if (!timer) return;
          clearTimeout(timer);
          timer = null;
          remaining = Math.max(0, remaining - (this.now() - startedAt));
        },
        continue: () => {
          if (!timer) start();
        },
        cancel: () => finish(false),
      };
      if (!this.store.agent(id)?.paused) start();
    });
  }
  async failed(agent, batch, entry, error) {
    if (entry.stopped) return;
    const retried = entry.retryCount
      ? `Mu retried this turn ${entry.retryCount} ${entry.retryCount === 1 ? 'time' : 'times'} after model gateway 5xx errors.`
      : null;
    const lastError = retried ? `${error.message}\n${retried}` : error.message;
    this.store.updateAgent(agent.id, { status: 'error', activeMessageId: null, lastError });
    const conversationId = batch[0].conversationId || 'common';
    const conversation = this.store.conversation(conversationId);
    const recipients = ['user'];
    if (agent.id !== 'lead' && conversation?.members.includes('lead')) recipients.unshift('lead');
    for (const { from } of batch)
      if (from !== agent.id && conversation?.members.includes(from) && !recipients.includes(from))
        recipients.push(from);
    // Whole code points, so that the cut cannot leave half of a surrogate pair.
    const characters = Array.from(error.message);
    const shown =
      characters.length > MAX_NOTICE_DIAGNOSTIC_CHARS
        ? `${characters.slice(0, MAX_NOTICE_DIAGNOSTIC_CHARS).join('')}… (cut to ${MAX_NOTICE_DIAGNOSTIC_CHARS} characters; the agent's last error has the full text)`
        : error.message;
    const diagnostic = shown.replaceAll('@', '＠');
    const retryNotice = retried ?? 'no automatic retry was started.';
    const notice = `${recipients.map((id) => '@' + id).join(' ')} Mu runtime: agent ${agent.id} could not complete ${describeMessages(batch.map((item) => item.id))}: ${diagnostic}\n${batch.length === 1 ? 'The message remains' : 'The messages remain'} pending; ${retryNotice}${this.store.agent(agent.id).pendingResult ? ' Its completed response is saved; explicitly resuming delivers that response without running the task again.' : ''}`;
    await this.postFailureNotice(agent, conversationId, notice);
    if (agent.role === 'lead') await this.noticeLeadFailure(agent, batch, conversationId, diagnostic, retried);
  }
  async postFailureNotice(agent, conversationId, notice) {
    try {
      await this.chat.send('system', notice, conversationId);
    } catch (notificationError) {
      this.store.updateAgent(agent.id, {
        lastError: `${this.store.agent(agent.id).lastError}\nCould not post the failure notice in ${conversationId}: ${notificationError.message}`,
      });
    }
  }
  // Nobody can resume the lead but the user, and the room where its turn failed is one the user may not read. The user
  // reads the lead's direct chat, so the notice goes there too. It mentions nobody: an agent that cannot run reads nothing.
  async noticeLeadFailure(agent, batch, conversationId, diagnostic, retried) {
    const direct = this.store.ensureDirect(agent.id).id;
    if (direct === conversationId) return;
    const notice = `@user Mu runtime: the ${agent.role} stopped with an error and runs no turns until it is resumed, so nothing reaches it: not your messages, reminders or workers' reports. It could not complete ${describeMessages(batch.map((item) => item.id))} in ${conversationId}: ${diagnostic}\n${retried ? `${retried} ` : ''}Resume it from its card, or run \`node src/cli.mjs status --id ${agent.id} --status idle\`. Its messages stay pending, and it takes them again once resumed.`;
    await this.postFailureNotice(agent, direct, notice);
  }
  agentSocket(id) {
    if (!this.sockets) throw new Error('A pi agent needs the Mu socket service; start it through createApp');
    return this.sockets.ensure(id);
  }
  // `timeoutMs` ends a run that takes longer as a failure, with `timedOut` set on the error. The error of a failed run
  // carries in `turn` what its CLI reported before it failed, such as its spend, unless the adapter reports text.
  execute(command, agent, message, prompt, entry, { timeoutMs = null } = {}) {
    return new Promise((resolve, rejectRun) => {
      if (entry.stopped) return resolve(null);
      // Any sandboxed process can read another process's environment, so it carries no credential and
      // no prompt; only custom adapters, which may not read stdin, also get the prompt there.
      // Claude Code's cross-session messaging takes user messages from anyone who reads its socket and
      // token from a process environment, so it is off, and a messaging socket the service inherited is not passed on.
      // The launchd job's variables stay with the service, so that a Mu instance a turn starts is not taken for the job.
      // The model evals' credentials (MU_EVAL_*) are for their containers only.
      const {
        MU_TOKEN: _token,
        MU_TOKEN_FILE: _tokenFile,
        CLAUDE_CODE_MESSAGING_SOCKET: _socket,
        CLAUDE_CODE_MESSAGING_TOKEN: _messagingToken,
        ...inherited
      } = withoutVariables(process.env, [
        ...LAUNCHD_VARIABLES,
        ...Object.keys(process.env).filter((name) => name.startsWith('MU_EVAL_')),
      ]);
      const child = spawn(command.command, command.args, {
        cwd: agent.cwd,
        detached: true,
        env: {
          ...inherited,
          CLAUDE_CODE_HARBOR_KITE: '0',
          MU_URL: this.url,
          MU_AGENT_ID: agent.id,
          MU_LEAD_ID: 'lead',
          MU_ROLE: agent.role,
          MU_CLI: join(this.root, 'src/cli.mjs'),
          MU_SESSION_ID: agent.sessionId || '',
          MU_MESSAGE_ID: String(message.id),
          MU_CONVERSATION_ID: message.conversationId || 'common',
          ...(this.custom[agent.adapter] ? { MU_PROMPT: prompt } : {}),
          ...command.env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      entry.child = child;
      entry.gatewayFailureEvent = false;
      entry.outputEmitted ||= false;
      this.store.changed(['agents', agent.id]);
      let stdout = '',
        stdoutBytes = 0,
        stdoutTail = '',
        stderr = '',
        failure = null,
        line = '',
        lineBytes = 0,
        turn = emptyTurn();
      // A running process is terminated on failure; once it has exited, its process group ID may belong to another process.
      const fail = (error) => {
        if (failure) return;
        failure = error;
        this.terminate(entry);
      };
      // A run past its deadline fails even when it exits 0: a CLI that handles SIGTERM may still print a reply. Only the
      // time the run is not paused counts.
      let deadline = null,
        remaining = timeoutMs,
        armedAt = 0;
      const arm = () => {
        armedAt = this.now();
        deadline = setTimeout(
          () =>
            fail(
              Object.assign(new Error(`${command.command} did not finish within ${timeoutMs} ms`), { timedOut: true }),
            ),
          remaining,
        );
        deadline.unref();
      };
      if (timeoutMs) {
        arm();
        entry.onPause = () => {
          clearTimeout(deadline);
          remaining = Math.max(0, remaining - (this.now() - armedAt));
        };
        entry.onContinue = arm;
      }
      // An agent paused while its run was being prepared stops as soon as its process exists.
      if (this.store.agent(agent.id)?.paused) this.pauseTurn(agent.id);
      const handle = (text, report = fail) => {
        if (!text.trim()) return;
        let event;
        try {
          event = JSON.parse(text);
        } catch (error) {
          return report(new Error(`Invalid ${command.format} event: ${error.message}`));
        }
        try {
          if (hasTurnOutput(command.format, event)) entry.outputEmitted = true;
          if (isLocalGateway5xx(command.format, event)) entry.gatewayFailureEvent = true;
          const sessionBefore = turn.sessionId;
          turn = foldTurn(command.format, turn, event);
          if (turn.sessionId && turn.sessionId !== sessionBefore)
            this.recordSession(agent.id, message.conversationId || 'common', turn.sessionId);
          if (
            command.format === 'claude' &&
            event.type === 'assistant' &&
            !event.parent_tool_use_id &&
            Date.now() - (entry.usageRecordedAt || 0) >= LIVE_USAGE_INTERVAL_MS
          ) {
            entry.usageRecordedAt = Date.now();
            this.recordUsage(agent.id, agent.adapter, message.conversationId || 'common', turn.usage, { final: false });
          }
        } catch (error) {
          report(new Error(`Could not record ${command.format} session state: ${error.message}`));
        }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (data) => {
        stdoutTail = (stdoutTail + data).slice(-1000);
        // The process is being terminated; holding more of its output would only let it grow memory.
        if (failure) return;
        if (command.format === 'text') {
          stdout += data;
          stdoutBytes += Buffer.byteLength(data);
          if (stdoutBytes > MAX_TEXT_OUTPUT_BYTES)
            fail(
              new Error(
                `Agent output exceeded the ${mebibytes(MAX_TEXT_OUTPUT_BYTES)} limit for a text adapter's reply`,
              ),
            );
          return;
        }
        let start = 0;
        for (let end = data.indexOf('\n'); end !== -1; start = end + 1, end = data.indexOf('\n', start)) {
          handle(line + data.slice(start, end));
          line = '';
          lineBytes = 0;
        }
        const rest = data.slice(start);
        line += rest;
        lineBytes += Buffer.byteLength(rest);
        if (lineBytes > MAX_EVENT_LINE_BYTES)
          fail(
            new Error(
              `A single ${command.format} event line exceeded the ${mebibytes(MAX_EVENT_LINE_BYTES)} limit without a newline`,
            ),
          );
      });
      child.stderr.on('data', (data) => {
        stderr = (stderr + data).slice(-16000);
      });
      child.stdin.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
        if (error.code !== 'EPIPE') failure = error;
      });
      child.on('error', (error) => {
        failure = error;
      });
      child.on('close', (code, signal) => {
        if (entry.killTimer) clearTimeout(entry.killTimer);
        clearTimeout(deadline);
        if (entry.stopped) return resolve(null);
        const reject = (/** @type {Error} */ error) =>
          rejectRun(Object.assign(error, { turn: command.format === 'text' ? null : turn }));
        if (failure) return reject(failure);
        // The last event may end without a newline, and the CLI has exited, so the process group gets no signal. After a nonzero exit the line
        // may also be cut off; the exit is then the failure to report.
        let lastLineError = null;
        if (command.format !== 'text')
          handle(line, (error) => {
            lastLineError = error;
          });
        // A CLI that exits nonzero after reporting the turn's failure as an event, as Codex and Claude Code do, may leave only unrelated noise, such as MCP connection errors, on stderr.
        if (code !== 0) {
          const error = Object.assign(
            new Error(
              `${command.command} exited ${code ?? signal}: ${turn.failure || stderr.trim().slice(-3000) || stdoutTail.trim() || 'no diagnostic output'}`,
            ),
            { gatewayRetryable: code !== null && entry.gatewayFailureEvent },
          );
          return reject(error);
        }
        if (lastLineError) return reject(lastLineError);
        // pi exits 0 after reporting a failed turn as an event; the turn fails in turnReply, and a gateway failure is retried like the nonzero exits.
        if (turn.failure && entry.gatewayFailureEvent)
          return reject(Object.assign(new Error(turn.failure), { gatewayRetryable: true }));
        resolve(command.format === 'text' ? { stdout } : turn);
      });
      // Claude Code takes a turn with pictures as a stream-json message that holds the prompt; see claudeImageInput.
      child.stdin.end(command.input ?? prompt);
    });
  }
  signal(entry, signal) {
    if (!entry.child?.pid) return;
    try {
      process.kill(-entry.child.pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      if (error.code !== 'EPERM') throw error;
      // macOS refuses a group signal with EPERM when the group holds only its leader, exited but not yet reaped (Node
      // reaps it on the next turn of the event loop); a group with a live member takes the signal. An unreaped leader
      // still accepts one, so it gets the signal directly. A reaped leader's process ID may belong to another process now.
      if (entry.child.exitCode !== null || entry.child.signalCode !== null) return;
      try {
        process.kill(entry.child.pid, signal);
      } catch (direct) {
        if (direct.code !== 'ESRCH') throw direct;
      }
    }
  }
  // SIGKILL follows SIGTERM unless the process exits first, so a process that ignores SIGTERM cannot keep its turn running.
  // A stopped process holds SIGTERM until it continues, so a paused one continues after it, to end by its own handler.
  terminate(entry) {
    this.signal(entry, 'SIGTERM');
    if (entry.paused) {
      entry.paused = false;
      this.signal(entry, 'SIGCONT');
    }
    entry.killTimer ??= setTimeout(() => this.signal(entry, 'SIGKILL'), KILL_DELAY_MS);
    entry.killTimer.unref();
  }
  stop(id) {
    const entry = this.running(id);
    if (entry) {
      entry.stopped = true;
      entry.retryWait?.cancel();
      this.terminate(entry);
    }
    // A stopped agent runs again only when it is resumed, so it is not left paused as well.
    return this.store.updateAgent(id, { status: 'stopped', activeMessageId: null, paused: null });
  }
  // Pause freezes the process of the agent's turn or explanation with SIGSTOP, which it cannot catch: the CLI and what
  // shares its process group (Claude Code's stdio MCP servers) stop at once, and no model call or tool call starts. The
  // CLIs run each shell command in a session of its own, so a command that already runs, such as a test or a push,
  // goes on; under Codex and pi it waits once its output fills the pipe that the CLI reads. See "Pause" in
  // docs/architecture.md. The agent's record keeps the pause, which kick() honors; the process is recorded there too,
  // so that a start after a crash can end it.
  pauseTurn(id) {
    const entry = this.running(id);
    entry?.retryWait?.pause();
    if (!entry?.child?.pid || entry.paused || entry.child.exitCode !== null || entry.child.signalCode !== null) return;
    this.signal(entry, 'SIGSTOP');
    entry.paused = true;
    entry.onPause?.();
    const pid = entry.child.pid;
    void this.processIdentity(pid)
      .then((identity) => {
        if (!identity || !entry.paused || entry.child.pid !== pid) return;
        const paused = this.store.agent(id)?.paused;
        if (paused) this.store.updateAgent(id, { paused: { ...paused, process: identity } });
      })
      .catch((error) => console.error(`Could not record the paused process ${pid} of @${id}: ${error.message}`));
  }
  continueTurn(id) {
    const entry = this.running(id);
    entry?.retryWait?.continue();
    if (!entry?.paused) return;
    entry.paused = false;
    this.signal(entry, 'SIGCONT');
    entry.onContinue?.();
  }
  // The record of a paused process lasts only as long as the process.
  forgetPausedProcess(id, entry) {
    const paused = this.store.agent(id)?.paused;
    if (!paused?.process || paused.process.pid !== entry.child?.pid) return;
    const { process: _process, ...rest } = paused;
    this.store.updateAgent(id, { paused: rest });
  }
  // Shutdown terminates running turns without stopping their agents; the next service start resumes the interrupted message.
  // Every running turn is terminated even when one signal fails, so that each is recorded as interrupted and resumes.
  close() {
    this.closed = true;
    const failures = [];
    for (const [id, entry] of [...this.active, ...this.explaining]) {
      Object.assign(entry, { stopped: true, shutdown: true });
      entry.retryWait?.cancel();
      try {
        this.terminate(entry);
      } catch (error) {
        failures.push(new Error(`Could not terminate the turn of @${id}: ${error.message}`, { cause: error }));
      }
    }
    if (failures.length) throw new AggregateError(failures, failures.map((failure) => failure.message).join('; '));
  }
  markInterrupted(id) {
    const agent = this.store.agent(id);
    if (!agent.activeMessageId) return;
    this.store.updateAgent(id, {
      status: agent.status === 'working' ? 'idle' : agent.status,
      activeMessageId: null,
      interruptedMessageId: agent.activeMessageId,
    });
  }
}
