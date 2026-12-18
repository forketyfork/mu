import { access, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { initializeHome, resolveDataDir, resolveHome } from './home.mjs';
import { documentSource, parseBlocks, sectionSource } from './visual-format.mjs';
import { MAX_HTML_BYTES, plainMessageText } from './attachments.mjs';
import { endsWithChoicesLine } from './choices.mjs';
import { IMAGE_TYPES, MAX_IMAGES, checkImage, sizeLabel } from './images.mjs';
import { MAX_MESSAGE_FILES } from './uploads.mjs';

const help = `Mu — local agent team

Usage: node src/cli.mjs COMMAND [options]

  spawn, register  --id ID --adapter NAME --cwd DIR --task TEXT [--model MODEL] [--effort LEVEL] [--role worker|lead] [--conversation ID] [--task-id ID | --task-title TITLE]
                  (TEXT: at most 1800 characters; post a longer brief with say --file first and point to its message)
                  (--model: the native CLI's model name or alias for claude, codex and pi; required for pi; default: the CLI's configured model)
                  (--effort: reasoning effort for every turn; claude: low|medium|high|xhigh|max,
                   codex: none|minimal|low|medium|high|xhigh|max, pi: off|minimal|low|medium|high|xhigh|max; default: the CLI's)
  say             [--from ID] [--conversation ID] TEXT  (or --file FILE) [--image FILE]... [--attach-from MESSAGE_ID[:INDEX]]... [--html FILE [--title TITLE]] [--choices "Yes|No"]
                  (--image: attach a PNG, JPEG, GIF or WebP picture, at most 8 MiB and 8000 pixels a side; repeat for
                   up to 4. The dashboard shows it under the message, and an agent that receives it sees it)
                  (--attach-from: attach a stored file from a member-visible message; omit :INDEX to attach every file)
                  (--html: attach a self-contained HTML page, at most 256 KiB, that the dashboard runs in a sandboxed
                   frame under the message, without network access; --title names it, default: the file name)
                  (--choices: 2–6 answers, separated by |, that the dashboard offers the user as buttons; a click
                   sends the label back to the sender as the user's message, quoting the last line of TEXT)
  say --digest    TEXT  (or --file FILE)  (lead; holds a routine result for your direct chat with the user. Mu posts the
                   held results there as one message, grouped by room, at the end of each window, on the hour by
                   default. When the user writes there, only the full result text repeated verbatim in the lead's reply
                   counts as included; paraphrases stay queued and may appear in the digest too. A window-end post
                   already in progress may also deliver an included result. No reply, a failure, or a late reply leaves
                   results queued for the window end. Decisions and failures never wait)
  digest list     (the results held for the digest)
  attachment      --message MESSAGE_ID  (prints the HTML page attached to a message)
  image           --message MESSAGE_ID [--index N] --out FILE  (saves picture N, default 1, of a message to a new FILE)
  file            --message MESSAGE_ID [--index N] --out FILE  (saves member-visible file N, default 1, to a new FILE)
  init            [--dry-run] [--accept ROLE_FILE] [--adopt]
                  (user's shell or managed lead; installs or upgrades instructions and seed files in MU_HOME, default ~/.mu)
  room create     --name NAME [--id ID] [--members lead,worker-one] [--source-conversation ID]
  room invite     --conversation ID --members worker-one,worker-two
  room list
  history         [--conversation ID] [--before MESSAGE_ID | --after MESSAGE_ID] [--limit COUNT]
  search          QUERY [--conversation ID] [--since TIME] [--until TIME] [--limit COUNT]
                  (full-text search of the messages in your conversations, best match first; every word must occur,
                   "quoted words" are a phrase, a trailing * matches a prefix. The shell removes double quotes and
                   expands *, so single-quote a query that has them: search '"merge queue" fail*'. TIME is a date, midnight UTC, or has
                   an offset or zone: 2026-12-07, 2026-12-07T20:40+01:00. Each hit has an ID and a snippet; read the
                   message with history --conversation ID --after HIT_ID-1 --limit 1)
  task create     --title TITLE --conversation ID [--description TEXT] [--agents worker-one,reviewer]
  task list       [--include-verified] [--conversation ID]
  task update     --id ID [--title TEXT] [--description TEXT] [--result TEXT | --file FILE] [--status active|ready] [--agents IDS]
  task retire     --id ID  (lead; verified tasks only)
  waiting add     --text TEXT [--message-id N] [--task-id ID]
                  (lead; one plain sentence about a decision that blocks a task, no PR or task IDs. The card opens the
                   message that asks the question, or the task when no single message holds the decision)
  waiting list
  waiting update  --id CARD_ID [--message-id N|none] [--task-id ID|none]  (lead; changes the links of a card, not its text)
  waiting remove  --id CARD_ID  (lead; once the decision is made)
  reminder create --at TIME --conversation ID --agent ID --text TEXT [--repeat daily|weekdays]
                  (lead; at TIME Mu posts TEXT in the conversation, mentioning the agent, which wakes it. TIME has an
                   offset or zone: 2026-12-07T20:40+01:00, 2026-12-07T19:40Z or "2026-12-07 20:40 Europe/Berlin".
                   Repeat uses the local clock time in TIME's zone. A missed series posts one late occurrence, then
                   skips other missed times. One-shots due while Mu was not running post at the next start, with how late)
  reminder list   (pending reminders of your conversations)
  reminder update --id ID [--at TIME] [--agent ID] [--text TEXT] [--repeat daily|weekdays|none]
                  (lead or user; a pending reminder, checked as at create; none clears recurrence)
  reminder cancel --id ID  (lead or user)
  activity add    --text TEXT [--lane focus|control] [--task-ids IDS]  (lead; focus: waits on the user, control: waits on others)
  activity list   [--include-checked]
  activity edit   --id ID [--text TEXT] [--lane focus|control] [--position N]  (lead; position 1 is the top of the lane)
  activity check  --id ID  (lead; only when the user asks)
  activity uncheck --id ID  (lead; restores a checked-off activity)
  activity delete --id ID  (lead; only when the user asks; the history is kept)
  activity history --id ID
  activity link   --id ID --task-id TASK_ID  (lead; a task belongs to one activity, so this moves it)
  activity unlink --id ID --task-id TASK_ID  (lead)
  visual create   --file FILE [--title TITLE] [--task-id ID] [--conversation ID]
                  (FILE: Markdown; "# Title" names the visual, each "## Heading {#id}" starts a section, and a
                   fenced block such as mermaid is a rich block. "visual guide" explains the format)
  visual patch    --id ID [--file FILE [--replace]] [--remove SECTIONS] [--move SECTION]
                  [--after SECTION | --before SECTION | --first] [--title TITLE] [--resolves COMMENTS] [--amend]
                  (author only. FILE holds the changed or new sections; --replace: FILE is the whole document.
                   The changes of one turn make one new version; --amend is for manual agents.
                   --resolves: the user's comments that this change, or an earlier one of the turn, answers)
  visual show     --id ID [--section SECTION | --source] [--version N]
                  (the outline, or the Markdown of one section or of the whole visual)
  visual comments --id ID [--version N] [--all]
                  (the user's comments that wait for an answer, each with its section, block, and quoted text or patch line;
                   --all: the answered ones too)
  visual answers  --id ID [--version N]
                  (the answers that the user sent to the questions of the visual's forms, by field ID, the
                   questions without an answer, and the sections that the sent answers hide)
  visual list     [--task-id ID] [--conversation ID] [--include-archived]
                  (archived visuals are left out unless asked for)
  visual archive  --id ID  (the user, or a lead on the user's request; the visual leaves the default list and stays readable)
  visual unarchive --id ID  (same; puts an archived visual back)
  pr guide        (the pull request analysis protocol)
  pr read         --id RUN [--file NUMBER] (outline and steps, or one changed file)
  pr step         --id RUN --json RECORD
  visual guide    (prints the visuals skill: when to write a visual, its format and how to revise it)
  inbox           [--id ID] [--wait SECONDS]
  ack             [--id ID] --message MESSAGE_ID
  status          [--id ID] --status STATUS [--task TEXT]
  configure       [--id ID] [--adapter NAME] [--model MODEL|default] [--cwd DIR] [--effort LEVEL|default] [--new-session]
                  (user; stopped or failed agents. default: the model or effort that the configuration or the CLI selects.
                   --new-session: forget the agent's native sessions, so its next turn starts from an empty context)
  stop            [--id ID]
  pause           --id ID,ID | --all  (user and lead; the lead pauses workers, never itself. Freezes each agent's running
                  turn at once and holds its next turns; a command the turn already started keeps running, but under
                  Codex or pi one that prints a lot waits for Continue)
  continue        --id ID,ID | --all  (user and lead; the paused turn goes on where it stopped, then queued messages run.
                  The lead cannot continue an agent the user paused)
  agents          [--id ID,ID] [--status STATUS,STATUS]
  state
  chat            [--to AGENT | --conversation ID]
  dashboard       (prints the user's dashboard sign-in link)
  service         (the running service: process, start time, launchd job, restart in progress)
  restart         [--conversation ID]  (lead and user; launchd only. Checks the checkout's code, then restarts
                  after the calling turn has ended; the new process reports in the conversation)

All commands accept --url URL (default MU_URL or http://127.0.0.1:4310; unix:/path for a socket).
The credential is MU_TOKEN, else the file named by MU_TOKEN_FILE, which Mu gives each managed
agent turn, else the user credential in the data directory (MU_DATA_DIR, default data in MU_HOME). The service decides the caller
from the credential: an agent always acts as itself, and the user credential acts as the user or
as a manual agent named by --from or MU_AGENT_ID.
Agent identity defaults to MU_AGENT_ID. Messages default to the user identity.
Messages use --conversation, then MU_CONVERSATION_ID, then common.
The --room option is an alias for --conversation.
The chat command is a human terminal client; it does not run an AI model.
`;

const commandOptions = {
  init: ['dry-run', 'accept', 'adopt'],
  spawn: ['id', 'adapter', 'model', 'effort', 'cwd', 'task', 'role', 'conversation', 'room', 'task-id', 'task-title'],
  register: [
    'id',
    'adapter',
    'model',
    'effort',
    'cwd',
    'task',
    'role',
    'conversation',
    'room',
    'task-id',
    'task-title',
  ],
  say: ['from', 'file', 'conversation', 'room', 'html', 'title', 'choices', 'image', 'attach-from', 'digest'],
  'digest:list': [],
  attachment: ['message'],
  image: ['message', 'index', 'out'],
  file: ['message', 'index', 'out'],
  'room:create': ['id', 'name', 'members', 'from', 'source-conversation'],
  'room:invite': ['conversation', 'room', 'members', 'from'],
  'room:list': [],
  history: ['conversation', 'room', 'before', 'after', 'limit'],
  search: ['conversation', 'room', 'since', 'until', 'limit'],
  'task:create': ['title', 'description', 'conversation', 'room', 'source-conversation', 'agents', 'from'],
  'task:list': ['include-verified', 'conversation', 'room'],
  'task:update': ['id', 'title', 'description', 'result', 'file', 'status', 'agents', 'from'],
  'task:retire': ['id', 'from'],
  'waiting:add': ['text', 'task-id', 'message-id', 'from'],
  'waiting:update': ['id', 'task-id', 'message-id', 'from'],
  'waiting:list': [],
  'waiting:remove': ['id', 'from'],
  'reminder:create': ['at', 'conversation', 'room', 'agent', 'text', 'repeat', 'from'],
  'reminder:list': [],
  'reminder:update': ['id', 'at', 'agent', 'text', 'repeat', 'from'],
  'reminder:cancel': ['id', 'from'],
  'activity:add': ['text', 'lane', 'task-ids', 'from'],
  'activity:list': ['include-checked'],
  'activity:edit': ['id', 'text', 'lane', 'position', 'from'],
  'activity:check': ['id', 'from'],
  'activity:uncheck': ['id', 'from'],
  'activity:delete': ['id', 'from'],
  'activity:history': ['id'],
  'activity:link': ['id', 'task-id', 'from'],
  'activity:unlink': ['id', 'task-id', 'from'],
  'visual:create': ['file', 'title', 'task-id', 'conversation', 'room', 'from'],
  'visual:patch': [
    'id',
    'file',
    'replace',
    'remove',
    'move',
    'after',
    'before',
    'first',
    'title',
    'resolves',
    'amend',
    'from',
  ],
  'visual:comments': ['id', 'version', 'all'],
  'visual:answers': ['id', 'version'],
  'visual:show': ['id', 'section', 'source', 'version'],
  'visual:list': ['task-id', 'conversation', 'room', 'include-archived'],
  'visual:archive': ['id', 'from'],
  'visual:unarchive': ['id', 'from'],
  'pr:guide': [],
  'pr:read': ['id', 'file'],
  'pr:step': ['id', 'json'],
  'visual:guide': [],
  inbox: ['id', 'wait'],
  ack: ['id', 'message'],
  status: ['id', 'status', 'task'],
  configure: ['id', 'adapter', 'model', 'cwd', 'effort', 'new-session'],
  stop: ['id'],
  pause: ['id', 'all'],
  continue: ['id', 'all'],
  agents: ['id', 'status'],
  state: [],
  chat: ['to', 'conversation', 'room'],
  dashboard: [],
  service: [],
  restart: ['conversation', 'room'],
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Longer than the service's whole start check (60 seconds), so a check that ends in time always answers.
const RESTART_TIMEOUT_MS = 90_000;

// The checkout held the data directory before it moved into the home; a credential still there means the move is due.
async function movePending(env, root) {
  if (env.MU_DATA_DIR !== undefined) return '';
  const legacy = join(root, '.mu', 'user-token');
  try {
    await access(legacy);
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
  return ` The checkout still holds ${legacy}: the data directory has not been moved into the Mu home yet. Until then, set MU_DATA_DIR=${join(root, '.mu')}.`;
}

/** The user credential in the data directory, for a caller without a turn credential, such as the user's shell. */
export async function readUserCredential(env, root = ROOT) {
  const file = join(resolveDataDir(env, resolveHome(env)), 'user-token');
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch (error) {
    throw new Error(
      `Cannot read the Mu user credential ${file}: ${error.message}. Start the service once to create it, or set MU_DATA_DIR to its data directory.${await movePending(env, root)}`,
      { cause: error },
    );
  }
}

async function credential(env) {
  if (env.MU_TOKEN) return env.MU_TOKEN;
  if (env.MU_TOKEN_FILE) {
    try {
      return (await readFile(env.MU_TOKEN_FILE, 'utf8')).trim();
    } catch (error) {
      throw new Error(
        `Cannot read this turn's Mu credential ${env.MU_TOKEN_FILE}: ${error.message}. Mu revokes it when the turn ends.`,
        { cause: error },
      );
    }
  }
  return readUserCredential(env);
}

function conversationOption(values) {
  if (values.conversation && values.room) throw new Error('Use either --conversation or --room.');
  return values.conversation ?? values.room;
}

function ownConversationNote(conversationId) {
  return `Posted to ${conversationId}, the conversation of your current turn. The final text of this turn is posted there too: if this message already is your answer, end the turn with exactly NO_REPLY.`;
}

function members(value) {
  return [
    ...new Set(
      (value ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
}

function required(value, name) {
  if (!value?.trim()) throw new Error(`Missing ${name}. See --help.`);
  return value;
}

function integer(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!/^\d+$/.test(value ?? '')) throw new Error(`${name} must be an integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

// MU_URL is http://host:port or unix:/absolute/socket/path; a sandboxed agent has only its socket.
/**
 * @param {string} url
 * @param {string} path
 * @param {{method?: string, body?: unknown, signal?: AbortSignal, token?: string, binary?: boolean}} [options]
 * `binary`: a successful answer is bytes, such as a picture, and comes back as a Buffer; an error is still JSON.
 */
export async function send(url, path, { method = 'GET', body, signal, token, binary = false } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = {
    ...(payload === undefined
      ? {}
      : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  let target;
  if (url.startsWith('unix:')) {
    const socketPath = url.slice('unix:'.length);
    if (!isAbsolute(socketPath)) throw new Error(`Invalid Mu URL ${url}: a socket URL needs an absolute path`);
    target = { socketPath, path };
  } else {
    const parsed = new URL(path, url);
    target = { host: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}` };
  }
  let status, bytes;
  try {
    ({ status, bytes } = await new Promise((resolveResponse, reject) => {
      const outgoing = httpRequest(
        // One request per connection: the service closes a connection that stays idle for five seconds, and a stalled
        // service does so before it reads a request that arrived meanwhile on such a connection, which shows as ECONNRESET.
        { ...target, agent: false, method, headers, signal: signal ?? AbortSignal.timeout(35_000) },
        (response) => {
          /** @type {Buffer[]} */
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => resolveResponse({ status: response.statusCode, bytes: Buffer.concat(chunks) }));
          response.on('error', reject);
        },
      );
      outgoing.on('error', reject);
      outgoing.end(payload);
    }));
  } catch (error) {
    throw new Error(`Cannot reach Mu at ${url}: ${error.message}`, { cause: error });
  }
  if (binary && status >= 200 && status < 300) return bytes;
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`Mu returned non-JSON data (HTTP ${status}).`);
  }
  if (status < 200 || status >= 300)
    throw Object.assign(new Error(data.error ?? `Mu returned HTTP ${status}.`), { status });
  return data;
}

// A CLI newer than the running service sends a digest request that the service does not know.
async function digestRequest(request, url, options) {
  try {
    return await request(url, '/api/digest', options);
  } catch (error) {
    if (error.status !== 404) throw error;
    throw new Error(`${error.message}: the running Mu service has no digest yet, so Mu must restart first.`, {
      cause: error,
    });
  }
}

// The page is read as bytes, so that a file too large or not UTF-8 is refused with its name before it is sent.
async function htmlAttachment(file, title) {
  const bytes = await readFile(file);
  if (bytes.length > MAX_HTML_BYTES)
    throw new Error(
      `${file} has ${bytes.length} bytes; an HTML attachment holds at most ${MAX_HTML_BYTES / 1024} KiB. Inline only what the page needs, or write a visual.`,
    );
  let html;
  try {
    html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file} is not UTF-8 text; an HTML attachment is a UTF-8 page.`);
  }
  return { type: 'html', title: title ?? basename(file, extname(file)), html };
}

// Each picture is checked by its file name before anything is sent, as the service checks it again.
async function imageUploads(files) {
  if (files.length > MAX_IMAGES) throw new Error(`A message holds at most ${MAX_IMAGES} images; got ${files.length}.`);
  return Promise.all(
    files.map(async (file) => {
      const data = await readFile(file);
      try {
        checkImage(data, file);
      } catch (error) {
        throw new Error(`${error.message}.`, { cause: error });
      }
      return { data: data.toString('base64') };
    }),
  );
}

const CHAT_POLL_MS = 1000;
const CHAT_BACKLOG = 20;

// Reads one conversation only: its latest messages at the start, then the messages after the last one shown. The
// whole state holds the latest messages of every conversation, so asking for it every second made the service read
// and send megabytes to show one new line.
/**
 * @param {string} url
 * @param {string} conversationId
 * @param {string} token
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, pollMs?: number}} [terminal]
 */
async function terminalChat(
  url,
  conversationId,
  token,
  { input: source = process.stdin, output = process.stdout, pollMs = CHAT_POLL_MS } = {},
) {
  const request = send;
  const conversation = (await request(url, '/api/conversations', { token })).find((item) => item.id === conversationId);
  if (!conversation) throw new Error(`Unknown conversation: ${conversationId}. Use room list to see conversations.`);
  const history = async (query, signal) =>
    (
      await request(url, `/api/conversations/${encodeURIComponent(conversationId)}/messages?${query}`, {
        signal,
        token,
      })
    ).messages;
  let lastId = 0;
  const show = (messages) => {
    for (const message of messages) {
      if (message.id > lastId) {
        output.write(`${message.from}: ${plainMessageText(message)}\n`);
        lastId = message.id;
      }
    }
  };
  show(await history(`limit=${CHAT_BACKLOG}`));
  output.write(
    `${conversation.name} (${conversationId}). ${conversation.kind === 'direct' ? 'Messages are delivered directly; no mention is needed.' : 'Mention an agent or @all to deliver a message.'} Type /quit to leave.\n`,
  );
  const input = createInterface({
    input: source,
    output,
    terminal: /** @type {{isTTY?: boolean}} */ (source).isTTY,
  });
  input.setPrompt('you> ');
  input.prompt();
  let closed = false;
  let pollError;
  const controller = new AbortController();
  input.on('close', () => {
    closed = true;
    controller.abort();
  });
  const poll = (async () => {
    while (!closed) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      if (closed) break;
      try {
        // A page holds the oldest messages after the cursor, so more than a page of new messages arrives over
        // the next polls, in order and without a gap.
        const fresh = await history(`after=${lastId}`, controller.signal);
        if (fresh.length) {
          output.write('\n');
          show(fresh);
          input.prompt(true);
        }
      } catch (error) {
        if (!closed) {
          pollError = error;
          input.close();
        }
      }
    }
  })();
  try {
    for await (const line of input) {
      const text = line.trim();
      if (text === '/quit') break;
      if (text) {
        await request(url, '/api/messages', { method: 'POST', token, body: { from: 'user', conversationId, text } });
      }
      input.prompt();
    }
  } finally {
    input.close();
    await poll;
  }
  if (pollError) throw pollError;
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  { restartTimeoutMs = RESTART_TIMEOUT_MS, terminal = undefined } = {},
) {
  let [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    return help;
  }
  if (['room', 'task', 'waiting', 'reminder', 'digest', 'activity', 'visual', 'pr'].includes(command)) {
    const [action, ...rest] = args;
    if (!action || action === '--help' || action === '-h') return help;
    command = `${command}:${action}`;
    args = rest;
  }
  const allowed = commandOptions[command];
  if (!allowed) throw new Error(`Unknown command: ${command}. See --help.`);
  const options = Object.fromEntries([...allowed, 'url'].map((name) => [name, { type: 'string' }]));
  options.help = { type: 'boolean', short: 'h' };
  if (options.image && command === 'say') options.image = { type: 'string', multiple: true };
  if (options['attach-from'] && command === 'say') options['attach-from'] = { type: 'string', multiple: true };
  for (const flag of [
    'include-verified',
    'include-checked',
    'include-archived',
    'new-session',
    'dry-run',
    'adopt',
    'replace',
    'first',
    'amend',
    'source',
    'all',
    'digest',
  ])
    if (options[flag]) options[flag] = { type: 'boolean' };
  // The options are chosen per command, so parseArgs cannot type the values; every option is a string except the boolean flags.
  /** @type {{values: Record<string, any>, positionals: string[]}} */
  const { values, positionals } = parseArgs({
    args,
    options,
    allowPositionals: command === 'say' || command === 'search',
  });
  if (values.help) return help;
  const url = values.url ?? env.MU_URL ?? 'http://127.0.0.1:4310';
  const selectedConversation = conversationOption(values);
  if (values['task-id'] && values['task-title']) throw new Error('Use either --task-id or --task-title.');
  const id = () => encodeURIComponent(required(values.id ?? env.MU_AGENT_ID, '--id or MU_AGENT_ID'));
  if (command === 'init') {
    if (env.MU_AGENT_ID || env.MU_TOKEN || env.MU_TOKEN_FILE) {
      return send(url, '/api/home/init', {
        method: 'POST',
        token: await credential(env),
        body: {
          from: env.MU_AGENT_ID ?? 'user',
          dryRun: Boolean(values['dry-run']),
          ...(values.accept === undefined ? {} : { accept: values.accept }),
          adopt: Boolean(values.adopt),
        },
      });
    }
    return initializeHome({
      env,
      home: resolveHome(env),
      dryRun: Boolean(values['dry-run']),
      accept: values.accept,
      adopt: Boolean(values.adopt),
    });
  }
  // The guide describes the commands of this checkout, so it is read from it and needs no running service.
  if (command === 'pr:guide')
    return (await readFile(join(ROOT, 'skills/pr-analysis/SKILL.md'), 'utf8')).replace(/^---\n[\s\S]*?\n---\n+/, '');
  if (command === 'visual:guide')
    return (await readFile(join(ROOT, 'skills/visuals/SKILL.md'), 'utf8')).replace(/^---\n[\s\S]*?\n---\n+/, '');
  if (command === 'dashboard') {
    if (env.MU_TOKEN || env.MU_TOKEN_FILE)
      throw new Error(
        "This shell holds an agent credential (MU_TOKEN or MU_TOKEN_FILE); the dashboard sign-in link is the user's.",
      );
    return `${url.startsWith('unix:') ? 'http://127.0.0.1:4310' : new URL(url).origin}/?token=${await credential(env)}\n`;
  }
  const token = await credential(env);
  const request = (target, path, options = {}) => send(target, path, { ...options, token });
  switch (command) {
    case 'pr:read':
      return request(
        url,
        '/api/pulls/runs/' + id() + (values.file === undefined ? '' : '?file=' + encodeURIComponent(values.file)),
      );
    case 'pr:step':
      return request(url, '/api/pulls/runs/' + id() + '/step', {
        method: 'POST',
        body: JSON.parse(required(values.json, '--json')),
      });
    case 'spawn':
    case 'register': {
      const role = values.role ?? 'worker';
      const task = command === 'register' ? (values.task ?? '') : required(values.task, '--task');
      if (role === 'worker' && task.trim()) {
        if (!values['task-id'] && !values['task-title'])
          throw new Error(
            'Worker assignments require --task-id or --task-title. Create a tracked task before starting work.',
          );
        required(selectedConversation, '--conversation for the task room');
      }
      return request(url, '/api/agents', {
        method: 'POST',
        body: {
          from: env.MU_AGENT_ID === values.id ? 'user' : (env.MU_AGENT_ID ?? 'user'),
          id: required(values.id, '--id'),
          role,
          adapter: required(values.adapter, '--adapter'),
          ...(values.model === undefined ? {} : { model: values.model }),
          ...(values.effort === undefined ? {} : { effort: values.effort }),
          cwd: resolve(required(values.cwd, '--cwd')),
          task,
          ...(selectedConversation === undefined ? {} : { conversationId: selectedConversation }),
          ...(values['task-id'] === undefined ? {} : { taskId: values['task-id'] }),
          ...(values['task-title'] === undefined ? {} : { taskTitle: values['task-title'] }),
        },
      });
    }
    case 'say': {
      if (values.file && positionals.length) throw new Error('Use either message text or --file.');
      if (values.title !== undefined && values.html === undefined)
        throw new Error('--title names an --html attachment.');
      const attachFrom = (values['attach-from'] ?? []).map((reference) => {
        const match = /^(\d+)(?::(\d+))?$/.exec(reference);
        if (!match) throw new Error('--attach-from must be MESSAGE_ID or MESSAGE_ID:INDEX.');
        return {
          messageId: integer(match[1], '--attach-from message ID', 1),
          ...(match[2] === undefined ? {} : { index: integer(match[2], '--attach-from index', 1, MAX_MESSAGE_FILES) }),
        };
      });
      const text = values.file ? await readFile(values.file, 'utf8') : positionals.join(' ');
      if (endsWithChoicesLine(text))
        throw new Error(
          'The text ends with a "Choices:" line, which say posts as plain text: only a final reply turns that line into buttons. Remove the line, end the text with the question, and pass the answers with --choices "A|B".',
        );
      const from = values.from ?? env.MU_AGENT_ID ?? 'user';
      if (values.digest) {
        for (const [flag, value] of [
          [values.room === undefined ? '--conversation' : '--room', selectedConversation],
          ['--choices', values.choices],
          ['--image', values.image],
          ['--attach-from', values['attach-from']],
          ['--html', values.html],
        ])
          if (value !== undefined)
            throw new Error(
              `say --digest takes no ${flag}: it holds a routine result for your direct chat with the user. Send a question, a decision, a failure or an attachment with say alone.`,
            );
        return digestRequest(request, url, { method: 'POST', body: { from, text: required(text, 'message text') } });
      }
      const conversationId = selectedConversation ?? env.MU_CONVERSATION_ID ?? 'common';
      const attachment = values.html === undefined ? undefined : await htmlAttachment(values.html, values.title);
      const images = values.image === undefined ? undefined : await imageUploads(values.image);
      const choices = values.choices?.split('|').map((label) => label.trim());
      const sent = await request(url, '/api/messages', {
        method: 'POST',
        body: {
          from,
          conversationId,
          text: required(text, 'message text'),
          ...(attachment && { attachment }),
          ...(images && { images }),
          ...(attachFrom.length && { attachFrom }),
          ...(choices && { choices }),
        },
      });
      // A service started before images existed posts the text and drops the pictures without an error.
      if (images && (sent.images?.length ?? 0) < images.length)
        throw new Error(
          `Mu posted message #${sent.id} without its images: the running service is older than this CLI. Restart Mu, then send the images again.`,
        );
      // A service started before attachments existed posts the text and drops the page without an error.
      if (attachment && !sent.attachment)
        throw new Error(
          `Mu posted message #${sent.id} without its HTML attachment: the running service is older than this CLI. Restart Mu, then send the page again.`,
        );
      if (choices && !sent.choices)
        throw new Error(
          `Mu posted message #${sent.id} without its choices: the running service is older than this CLI. Restart Mu, then ask again.`,
        );
      if (attachFrom.length && (sent.files?.length ?? 0) < (images?.length ?? 0) + attachFrom.length)
        throw new Error(
          `Mu posted message #${sent.id} without the forwarded files: the running service is older than this CLI. Restart Mu, then send the files again.`,
        );
      // A managed turn also posts its final text to its own conversation. The turn prompt says so, but a context
      // compaction in the middle of the turn drops the prompt, and the agent then answers twice: with this message and
      // with its final text. The note reaches the agent after the compaction, at the moment it could repeat itself.
      const ownTurnConversation =
        env.MU_MESSAGE_ID !== undefined && from === env.MU_AGENT_ID && conversationId === env.MU_CONVERSATION_ID;
      return ownTurnConversation ? { ...sent, note: ownConversationNote(conversationId) } : sent;
    }
    case 'attachment': {
      const message = integer(required(values.message, '--message'), '--message', 1);
      return (await request(url, `/api/messages/${message}/attachment`)).html;
    }
    case 'image': {
      const id = integer(required(values.message, '--message'), '--message', 1);
      const index = values.index === undefined ? 1 : integer(values.index, '--index', 1, MAX_IMAGES);
      const out = resolve(required(values.out, '--out'));
      const message = await request(url, `/api/messages/${id}`);
      const image = message.images?.[index - 1];
      if (!image)
        throw new Error(
          message.images?.length
            ? `Message #${id} has ${message.images.length} images; --index must be 1–${message.images.length}.`
            : `Message #${id} has no images.`,
        );
      const bytes = await request(url, `/api/messages/${id}/images/${index}`, { binary: true });
      try {
        await writeFile(out, bytes, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`${out} exists; give --out a new file name.`, { cause: error });
        throw error;
      }
      return `Saved image ${index} of message #${id} (${IMAGE_TYPES[image.type]?.name ?? image.type}, ${image.width}×${image.height}, ${sizeLabel(bytes.length)}) to ${out}`;
    }
    case 'file': {
      const messageId = integer(required(values.message, '--message'), '--message', 1);
      const index = values.index === undefined ? 1 : integer(values.index, '--index', 1, MAX_MESSAGE_FILES);
      const out = resolve(required(values.out, '--out'));
      const message = await request(url, `/api/messages/${messageId}`);
      const file = message.files?.[index - 1];
      if (!file)
        throw new Error(
          message.files?.length
            ? `Message #${messageId} has ${message.files.length} files; --index must be 1–${message.files.length}.`
            : `Message #${messageId} has no files.`,
        );
      const bytes = await request(url, `/api/messages/${messageId}/files/${index}`, { binary: true });
      try {
        await writeFile(out, bytes, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`${out} exists; give --out a new file name.`, { cause: error });
        throw error;
      }
      return `Saved file ${index} of message #${messageId} (${file.name}, ${sizeLabel(bytes.length)}) to ${out}`;
    }
    case 'room:create':
      return request(url, '/api/conversations', {
        method: 'POST',
        body: {
          kind: 'room',
          name: required(values.name, '--name'),
          ...(values.id === undefined ? {} : { id: values.id }),
          members: members(values.members),
          from: values.from ?? env.MU_AGENT_ID ?? 'user',
          ...((values['source-conversation'] ?? env.MU_CONVERSATION_ID) === undefined
            ? {}
            : { sourceConversationId: values['source-conversation'] ?? env.MU_CONVERSATION_ID }),
        },
      });
    case 'room:invite':
      return request(
        url,
        `/api/conversations/${encodeURIComponent(required(selectedConversation, '--conversation'))}/members`,
        {
          method: 'POST',
          body: {
            members: members(required(values.members, '--members')),
            from: values.from ?? env.MU_AGENT_ID ?? 'user',
          },
        },
      );
    case 'room:list':
      return request(url, '/api/conversations');
    case 'history': {
      const conversation = selectedConversation ?? env.MU_CONVERSATION_ID ?? 'common';
      const query = new URLSearchParams({ limit: String(integer(values.limit ?? '300', '--limit', 1, 1000)) });
      if (values.before !== undefined && values.after !== undefined) throw new Error('Use either --before or --after.');
      if (values.before !== undefined) query.set('before', String(integer(values.before, '--before', 1)));
      if (values.after !== undefined) query.set('after', String(integer(values.after, '--after', 0)));
      return request(url, `/api/conversations/${encodeURIComponent(conversation)}/messages?${query}`);
    }
    case 'search': {
      const query = new URLSearchParams({ q: required(positionals.join(' '), 'search query') });
      if (selectedConversation !== undefined) query.set('conversation', selectedConversation);
      for (const name of ['since', 'until']) if (values[name] !== undefined) query.set(name, values[name]);
      if (values.limit !== undefined) query.set('limit', String(integer(values.limit, '--limit', 1, 100)));
      return request(url, `/api/search?${query}`);
    }
    case 'task:create':
      return request(url, '/api/tasks', {
        method: 'POST',
        body: {
          title: required(values.title, '--title'),
          description: values.description ?? '',
          conversationId: required(selectedConversation ?? env.MU_CONVERSATION_ID, '--conversation'),
          ...((values['source-conversation'] ?? env.MU_CONVERSATION_ID) === undefined
            ? {}
            : { sourceConversationId: values['source-conversation'] ?? env.MU_CONVERSATION_ID }),
          agentIds: members(values.agents),
          from: values.from ?? env.MU_AGENT_ID ?? 'user',
        },
      });
    case 'task:list': {
      const tasks = await request(url, values['include-verified'] ? '/api/tasks?include=verified' : '/api/tasks');
      return selectedConversation ? tasks.filter((task) => task.conversationId === selectedConversation) : tasks;
    }
    case 'task:update': {
      if (values.file && values.result !== undefined) throw new Error('Use either --result or --file.');
      const body = { from: values.from ?? env.MU_AGENT_ID ?? 'user' };
      for (const key of ['title', 'description', 'result', 'status']) {
        if (values[key] !== undefined) body[key] = values[key];
      }
      if (values.file) body.result = await readFile(values.file, 'utf8');
      if (values.agents !== undefined) body.agentIds = members(values.agents);
      if (Object.keys(body).length === 1) throw new Error('Provide a task field to update.');
      return request(url, `/api/tasks/${encodeURIComponent(required(values.id, '--id'))}`, { method: 'PATCH', body });
    }
    case 'waiting:add':
      return request(url, '/api/waiting', {
        method: 'POST',
        body: {
          text: required(values.text, '--text'),
          ...(values['task-id'] === undefined ? {} : { taskId: values['task-id'] }),
          ...(values['message-id'] === undefined
            ? {}
            : { messageId: integer(values['message-id'], '--message-id', 1) }),
          from: values.from ?? env.MU_AGENT_ID ?? 'user',
        },
      });
    case 'waiting:update': {
      const body = { from: values.from ?? env.MU_AGENT_ID ?? 'user' };
      if (values['task-id'] !== undefined) body.taskId = values['task-id'] === 'none' ? null : values['task-id'];
      if (values['message-id'] !== undefined)
        body.messageId = values['message-id'] === 'none' ? null : integer(values['message-id'], '--message-id', 1);
      if (Object.keys(body).length === 1) throw new Error('Provide --task-id or --message-id to change.');
      return request(url, `/api/waiting/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'PATCH',
        body,
      });
    }
    case 'waiting:list':
      return request(url, '/api/waiting');
    case 'waiting:remove':
      return request(url, `/api/waiting/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'DELETE',
        body: { from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'reminder:create':
      if (values.repeat === 'none') throw new Error('Use --repeat daily or --repeat weekdays when creating a series.');
      return request(url, '/api/reminders', {
        method: 'POST',
        body: {
          at: required(values.at, '--at'),
          conversationId: required(selectedConversation, '--conversation'),
          agentId: required(values.agent, '--agent'),
          text: required(values.text, '--text'),
          ...(values.repeat === undefined ? {} : { recurrence: values.repeat }),
          from: values.from ?? env.MU_AGENT_ID ?? 'user',
        },
      });
    case 'reminder:list':
      return request(url, '/api/reminders');
    case 'digest:list':
      return digestRequest(request, url);
    case 'reminder:update': {
      const body = { from: values.from ?? env.MU_AGENT_ID ?? 'user' };
      if (values.at !== undefined) body.at = values.at;
      if (values.agent !== undefined) body.agentId = values.agent;
      if (values.text !== undefined) body.text = values.text;
      if (values.repeat !== undefined) body.recurrence = values.repeat === 'none' ? null : values.repeat;
      if (Object.keys(body).length === 1) throw new Error('Provide --at, --agent, --text or --repeat to change.');
      return request(url, `/api/reminders/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'PATCH',
        body,
      });
    }
    case 'reminder:cancel':
      return request(url, `/api/reminders/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'DELETE',
        body: { from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'activity:add':
      return request(url, '/api/activities', {
        method: 'POST',
        body: {
          text: required(values.text, '--text'),
          ...(values.lane === undefined ? {} : { lane: values.lane }),
          ...(values['task-ids'] === undefined ? {} : { taskIds: members(values['task-ids']) }),
          from: values.from ?? env.MU_AGENT_ID ?? 'user',
        },
      });
    case 'activity:list':
      return request(url, values['include-checked'] ? '/api/activities?include=checked' : '/api/activities');
    case 'activity:edit': {
      const body = { from: values.from ?? env.MU_AGENT_ID ?? 'user' };
      for (const key of ['text', 'lane']) if (values[key] !== undefined) body[key] = values[key];
      if (values.position !== undefined) body.position = integer(values.position, '--position', 1, 10_000);
      if (Object.keys(body).length === 1) throw new Error('Provide --text, --lane or --position.');
      return request(url, `/api/activities/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'PATCH',
        body,
      });
    }
    case 'activity:check':
    case 'activity:uncheck':
      return request(url, `/api/activities/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'PATCH',
        body: { checked: command === 'activity:check', from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'activity:delete':
      return request(url, `/api/activities/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'DELETE',
        body: { from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'activity:history':
      return request(url, `/api/activities/${encodeURIComponent(required(values.id, '--id'))}/history`);
    case 'activity:link':
      return request(url, `/api/activities/${encodeURIComponent(required(values.id, '--id'))}/tasks`, {
        method: 'POST',
        body: { taskId: required(values['task-id'], '--task-id'), from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'activity:unlink':
      return request(
        url,
        `/api/activities/${encodeURIComponent(required(values.id, '--id'))}/tasks/${encodeURIComponent(required(values['task-id'], '--task-id'))}`,
        { method: 'DELETE', body: { from: values.from ?? env.MU_AGENT_ID ?? 'user' } },
      );
    case 'task:retire':
      return request(url, `/api/tasks/${encodeURIComponent(required(values.id, '--id'))}/retire`, {
        method: 'POST',
        body: { from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'visual:create':
      return request(url, '/api/visuals', {
        method: 'POST',
        body: {
          from: values.from ?? env.MU_AGENT_ID ?? 'user',
          source: await readFile(required(values.file, '--file'), 'utf8'),
          ...(values.title === undefined ? {} : { title: values.title }),
          ...(values['task-id'] === undefined ? {} : { taskId: values['task-id'] }),
          ...((selectedConversation ?? env.MU_CONVERSATION_ID) === undefined
            ? {}
            : { conversationId: selectedConversation ?? env.MU_CONVERSATION_ID }),
        },
      });
    case 'visual:patch': {
      if (values.replace && !values.file) throw new Error('--replace needs --file with the whole document.');
      const body = {
        from: values.from ?? env.MU_AGENT_ID ?? 'user',
        ...(values.file === undefined ? {} : { source: await readFile(values.file, 'utf8') }),
        ...(values.remove === undefined ? {} : { remove: members(values.remove) }),
        ...(values.resolves === undefined ? {} : { resolves: members(values.resolves) }),
        ...Object.fromEntries(
          ['move', 'after', 'before', 'title', 'replace', 'first', 'amend']
            .filter((key) => values[key] !== undefined)
            .map((key) => [key, values[key]]),
        ),
      };
      if (Object.keys(body).length === 1) throw new Error('Provide --file, --remove, --move, --title or --resolves.');
      return request(url, `/api/visuals/${encodeURIComponent(required(values.id, '--id'))}`, { method: 'PATCH', body });
    }
    case 'visual:show': {
      if (values.section && values.source) throw new Error('Use either --section or --source.');
      const query = values.version === undefined ? '' : `?version=${integer(values.version, '--version', 1)}`;
      const visual = await request(url, `/api/visuals/${encodeURIComponent(required(values.id, '--id'))}${query}`);
      const { shown, ...record } = visual;
      if (values.source) return documentSource(shown.title, shown.sections);
      if (values.section) {
        const section = shown.sections.find((item) => item.id === values.section);
        if (!section)
          throw new Error(
            `Version ${shown.number} of ${visual.id} has no section ${values.section}. Its sections: ${shown.sections.map((item) => item.id).join(', ')}.`,
          );
        return sectionSource(section);
      }
      // The outline, not the content: an agent reads one section when it needs it.
      return {
        ...record,
        shown: {
          number: shown.number,
          title: shown.title,
          changed: shown.changed,
          added: shown.added,
          removed: shown.removed,
          sections: shown.sections.map((section) => ({
            id: section.id,
            title: section.title,
            ...(section.when === undefined ? {} : { when: section.when }),
            bytes: Buffer.byteLength(section.body),
            blocks: parseBlocks(section.body).map((block) => block.type),
          })),
        },
      };
    }
    case 'visual:comments': {
      const version = values.version === undefined ? null : integer(values.version, '--version', 1);
      const comments = await request(url, `/api/visuals/${encodeURIComponent(required(values.id, '--id'))}/comments`);
      return comments
        .filter((comment) => comment.status === 'sent' && (values.all || comment.answeredIn === null))
        .filter((comment) => version === null || comment.version === version)
        .map(({ id: commentId, version: on, sectionId, block, quote, line, text, sentAt, answeredIn }) => ({
          id: commentId,
          version: on,
          sectionId,
          block,
          quote,
          line: line ?? null,
          text,
          sentAt,
          answeredIn,
        }));
    }
    case 'visual:answers': {
      const query = values.version === undefined ? '' : `?version=${integer(values.version, '--version', 1)}`;
      return request(url, `/api/visuals/${encodeURIComponent(required(values.id, '--id'))}/answers${query}`);
    }
    case 'visual:list': {
      const query = new URLSearchParams();
      if (values['task-id']) query.set('task', values['task-id']);
      if (selectedConversation) query.set('conversation', selectedConversation);
      if (values['include-archived']) query.set('include', 'archived');
      return request(url, `/api/visuals${query.size ? `?${query}` : ''}`);
    }
    case 'visual:archive':
    case 'visual:unarchive':
      return request(url, `/api/visuals/${encodeURIComponent(required(values.id, '--id'))}`, {
        method: 'PATCH',
        body: { archived: command === 'visual:archive', from: values.from ?? env.MU_AGENT_ID ?? 'user' },
      });
    case 'inbox': {
      const wait = integer(values.wait ?? '0', '--wait', 0, 25);
      return request(url, `/api/agents/${id()}/inbox?wait=${wait}`);
    }
    case 'ack':
      return request(url, `/api/agents/${id()}/ack`, {
        method: 'POST',
        body: { id: integer(values.message, '--message', 1) },
      });
    case 'status':
      return request(url, `/api/agents/${id()}`, {
        method: 'PATCH',
        body: {
          from: env.MU_AGENT_ID ?? 'user',
          status: required(values.status, '--status'),
          ...(values.task === undefined ? {} : { task: values.task }),
        },
      });
    case 'stop':
      return request(url, `/api/agents/${id()}/stop`, { method: 'POST', body: { from: env.MU_AGENT_ID ?? 'user' } });
    case 'pause':
    case 'continue': {
      if (Boolean(values.all) === (values.id !== undefined)) throw new Error(`${command} takes --id ID,ID or --all`);
      const agents = values.all ? undefined : values.id.split(',').map((agent) => agent.trim());
      return request(url, `/api/${command}`, {
        method: 'POST',
        body: { from: env.MU_AGENT_ID ?? 'user', ...(agents ? { agents } : { all: true }) },
      });
    }
    case 'configure':
      if (
        [values.adapter, values.model, values.cwd, values.effort, values['new-session']].every(
          (value) => value === undefined,
        )
      )
        throw new Error('Pass --adapter, --model, --cwd, --effort or --new-session.');
      return request(url, `/api/agents/${id()}`, {
        method: 'PATCH',
        body: {
          from: env.MU_AGENT_ID ?? 'user',
          ...(values.adapter === undefined ? {} : { adapter: values.adapter }),
          ...(values.model === undefined ? {} : { model: values.model === 'default' ? null : values.model }),
          ...(values['new-session'] ? { newSession: true } : {}),
          ...(values.cwd === undefined ? {} : { cwd: resolve(values.cwd) }),
          ...(values.effort === undefined ? {} : { effort: values.effort === 'default' ? null : values.effort }),
        },
      });
    case 'state':
      return request(url, '/api/state');
    case 'service':
      return request(url, '/api/service');
    // No launchctl fallback: only the service can check the new code, wait for the calling turn and authorize
    // the caller, so a service that does not answer is reported, not restarted.
    case 'restart':
      try {
        return await request(url, '/api/service/restart', {
          method: 'POST',
          signal: AbortSignal.timeout(restartTimeoutMs),
          body: {
            from: env.MU_AGENT_ID ?? 'user',
            ...((selectedConversation ?? env.MU_CONVERSATION_ID) === undefined
              ? {}
              : { conversationId: selectedConversation ?? env.MU_CONVERSATION_ID }),
          },
        });
      } catch (error) {
        // Only a refused connection proves that no service received the request; after a timeout the service may still restart.
        if (['ECONNREFUSED', 'ENOENT'].includes(error.cause?.code))
          throw new Error(
            `${error.message}. Nothing was restarted. If Mu runs as a launchd agent, the user can restart it with: launchctl kickstart -k gui/$(id -u)/LABEL, and read its log (see docs/launchd.md).`,
            { cause: error },
          );
        if (['TimeoutError', 'AbortError'].includes(error.cause?.name))
          throw new Error(
            `Mu did not answer the restart request within ${restartTimeoutMs / 1000} seconds, so its outcome is unknown: Mu may still restart. Do not request it again yet; check node src/cli.mjs service and the conversation for the restart notice.`,
            { cause: error },
          );
        throw error;
      }
    case 'agents': {
      // The registry keeps every retired agent, so the full list outgrows what an agent CLI shows of a command's output.
      const ids = members(values.id);
      const statuses = members(values.status);
      const agents = await request(url, '/api/agents');
      if (!ids.length && !statuses.length) return agents;
      return agents.filter(
        (agent) => (!ids.length || ids.includes(agent.id)) && (!statuses.length || statuses.includes(agent.status)),
      );
    }
    case 'chat':
      if (values.to && selectedConversation) throw new Error('Use either --to or --conversation.');
      if (values.to && !/^[a-z][a-z0-9-]{0,23}$/.test(values.to)) throw new Error('Invalid chat recipient.');
      await terminalChat(url, selectedConversation ?? `dm-${values.to ?? 'lead'}`, token, terminal);
      return undefined;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((result) => {
      if (result !== undefined)
        process.stdout.write(typeof result === 'string' ? result : `${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`mu: ${error.message}\n`);
      process.exitCode = 1;
    });
}
