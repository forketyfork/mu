import http from 'node:http';
import { startSleepNotices } from './sleep-notices.mjs';
import { mkdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, isAbsolute, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store, STATUSES, mentions } from './store.mjs';
import { Chat, MAX_MESSAGE_BYTES } from './chat.mjs';
import { Runner } from './runner.mjs';
import {
  MODEL_ADAPTERS,
  MODEL_REQUIRED_ADAPTERS,
  SANDBOXED_ADAPTERS,
  claudeLeadArgs,
  effortError,
  modelError,
} from './adapters.mjs';
import { AgentSockets, Identity, bearer } from './identity.mjs';
import { createTasks } from './tasks.mjs';
import { createWaiting } from './waiting.mjs';
import { createReminders, systemClock } from './reminders.mjs';
import { createDigest, DEFAULT_EVERY_MINUTES, checkedEveryMinutes } from './digest.mjs';
import { matchExpression, searchInstant, searchLimit } from './search.mjs';
import { answerText, choiceReplyId, validChoices } from './choices.mjs';
import { createActivities } from './activities.mjs';
import { createContexts } from './contexts.mjs';
import { createLocalFiles } from './local-files.mjs';
import { createPause, sweepPausedProcesses } from './pause.mjs';
import { createPulls } from './pulls.mjs';
import { createVisuals } from './visuals.mjs';
import { createEvals } from './evals.mjs';
import { containerRunner } from './eval-runner.mjs';
import { FRAME_DIRECTORIES, PAGE_POLICY, commonJsModule, frameAssetOf } from './browser-policy.mjs';
import { createDashboardStream } from './dashboard.mjs';
import { dependencyError } from './dependencies.mjs';
import { PricingCatalog } from './pricing.mjs';
import { readBrag } from './brag.mjs';
import { Transcripts } from './transcripts.mjs';
import {
  DEFAULTS,
  homeState,
  initializeHome,
  leftoverError,
  resolveConfigFile,
  resolveDataDir,
  resolveHome,
} from './home.mjs';
import { lockDataDir } from './lock.mjs';
import { commandPath, homeRootError, homeWorkspaceError } from './sandbox.mjs';
import {
  RESTART_EXIT_CODE,
  codeDigest,
  codeSnapshot,
  codeState,
  launchdJob,
  nodeReplacedError,
  readRestartRecord,
  removeRestartRecord,
  SERVICE_NODE,
  STARTED_NODE,
  startCheck,
  writeRestartRecord,
} from './service.mjs';
import { httpError as bad } from './http-error.mjs';
import { MAX_MESSAGE_BODY_BYTES, validateAttachment } from './attachments.mjs';
import { IMAGE_TYPES, MAX_IMAGES, MAX_IMAGES_BODY_BYTES, validateImages } from './images.mjs';
import { MAX_MESSAGE_FILES, MAX_UPLOAD_BYTES, UploadStore, uploadName } from './uploads.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// NUL and the CTCP marker would corrupt the IRC line that carries a message.
// eslint-disable-next-line no-control-regex -- the pattern is about control characters
const IRC_CONTROL = /[\0\x01]/;
function object(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw bad('Expected a JSON object');
  return value;
}
// The body is collected as bytes and decoded once: a message with images is tens of MiB, and measuring a growing
// string on every chunk would take time quadratic in its size.
async function body(request, limit = 512 * 1024) {
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit)
      throw bad(
        `Request exceeds ${limit < 1024 * 1024 ? `${limit / 1024} KiB` : `${(limit / 1024 / 1024).toFixed(1)} MiB`}`,
        413,
      );
    chunks.push(chunk);
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch (error) {
    if (error.status) throw error;
    throw bad('Invalid JSON body');
  }
}
async function binaryBody(request, limit) {
  /** @type {Buffer[]} */
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit)
      throw bad(
        `Request exceeds ${limit < 1024 * 1024 ? `${limit / 1024} KiB` : `${(limit / 1024 / 1024).toFixed(1)} MiB`}`,
        413,
      );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
// A picture goes out as the type that the service read from its bytes when it was posted, which is one of
// IMAGE_TYPES, never a type that a sender declared. nosniff keeps the browser to that type, and the sandbox policy
// gives anything opened as a document an opaque origin without script. The response needs the credential, so no cache
// keeps it for a request without one.
function sendImage(response, messageId, position, type, data) {
  if (!Object.hasOwn(IMAGE_TYPES, type) || !data)
    throw new Error(`Image ${position} of message ${messageId} is not stored`);
  response.writeHead(200, {
    'Content-Type': type,
    'Content-Length': data.length,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': `inline; filename="mu-message-${messageId}-image-${position}.${IMAGE_TYPES[type].extension}"`,
    'Cache-Control': 'no-store',
  });
  response.end(data);
}
function sendFile(response, file, data) {
  const encodedName = encodeURIComponent(file.name).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': data.length,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodedName}`,
    'Cache-Control': 'no-store',
  });
  response.end(data);
}
function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}
export async function createApp({
  root = ROOT,
  home = '',
  port = 4310,
  dataDir = join(resolve(home), 'data'),
  configFile = '',
  ircHost = '127.0.0.1',
  ircPort = 6667,
  channel = '#mu',
  custom = {},
  cliArgs = {},
  roleCliArgs = {},
  piSandbox = /** @type {import('./sandbox.mjs').PiSandbox} */ ({}),
  codexSandbox = /** @type {import('./sandbox.mjs').CodexSandbox} */ ({}),
  privatePaths = null,
  platform = process.platform,
  // What a local file link expands `~/` to, the program that opens it and the one that names a type's application;
  // tests replace all three.
  localFileHome = undefined,
  runOpen = undefined,
  defaultApp = undefined,
  chatFactory = null,
  database = null,
  pricingEnabled = true,
  pricingFetch = globalThis.fetch,
  pricing = new PricingCatalog({
    cacheFile: join(dataDir, 'litellm-prices.json'),
    enabled: pricingEnabled,
    fetch: pricingFetch,
  }),
  transcriptHomes = {},
  evalRunner = null,
  github = undefined,
  pullModels = undefined,
  installed = (name) => Boolean(commandPath(name)),
  pullWorkspaces = resolve(home) + '-workspaces',
  launchd = null,
  // The node that launchd and the start check run, and the binary this process started from.
  node = { path: SERVICE_NODE, started: STARTED_NODE },
  requireIrc = false,
  exit = /** @type {(code: number) => void} */ ((code) => process.exit(code)),
  env = process.env,
  restartWaitMs = 15 * 60_000,
  reconnectDelayMs = 5000,
  clock = systemClock,
  digestEveryMinutes = DEFAULT_EVERY_MINUTES,
} = {}) {
  if (!home) throw new Error('createApp needs the initialized Mu home');
  const resolvedHome = resolve(home);
  const homeEnv = { ...env, MU_DATA_DIR: dataDir };
  try {
    const installedHome = await homeState({ home: resolvedHome, root, env: homeEnv });
    const missingRoleFiles = installedHome.defaults.filter(({ state }) => state === 'missing').map(({ path }) => path);
    if (missingRoleFiles.length) throw new Error(`Missing required role files: ${missingRoleFiles.join(', ')}`);
  } catch (error) {
    throw new Error(
      `Mu home at ${resolvedHome} is missing or invalid: ${error.message}. Run node src/cli.mjs init from the user’s shell and resolve any reported conflicts.`,
      { cause: error },
    );
  }
  for (const [name, roots] of [
    ['piSandbox', piSandbox.writableRoots || []],
    ['codexSandbox', codexSandbox.writableRoots || []],
  ])
    for (const root of roots) {
      const error = homeRootError(root, resolvedHome, `The ${name}.writableRoots entry`);
      if (error) throw new Error(error);
    }
  // Checked when an agent is created or changed, so the refusal comes before the turn that would fail on it.
  const sandboxedWorkspaceError = (adapter, cwd) =>
    SANDBOXED_ADAPTERS.includes(adapter) ? homeWorkspaceError(cwd, resolvedHome, `The ${adapter} agent's cwd`) : null;
  // A pi agent reaching Mu's port or the IRC broker could bypass its socket-bound identity.
  for (const reserved of [port, ircPort])
    if ((piSandbox.localPorts || []).includes(reserved))
      throw new Error(
        `piSandbox.localPorts cannot include ${reserved}: pi agents reach Mu only through their own socket, and the IRC broker accepts any nickname`,
      );
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // The file the entry point loaded the configuration from; a change to it makes the running code stale.
  configFile ||= resolveConfigFile(env, resolvedHome);
  // Taken before anything else starts, so it describes the code this process loaded; a later change makes it stale.
  const loadedCode = await codeSnapshot(root, { configFile });
  const startedAt = new Date().toISOString();
  const lock = lockDataDir(dataDir, { pid: process.pid, root, port, startedAt });
  /** @type {Store} */
  let store;
  /** @type {Identity} */
  let identity;
  /** @type {UploadStore} */
  let uploads;
  // The database and the user credential are what a damaged data directory breaks; the lock must not outlive them.
  try {
    uploads = new UploadStore(dataDir);
    await uploads.initialize();
    store = new Store(database || join(dataDir, 'mu.sqlite'), { commonChannel: channel, uploads });
    identity = new Identity({ dataDir });
  } catch (error) {
    store?.close();
    lock.release();
    throw error;
  }
  const options = {
    host: ircHost,
    port: ircPort,
    channel,
    onMessage: (...args) => store.addMessage(...args),
    getConversation: (id) => store.conversation(id),
    joinsCommon: (id) => !store.agent(id)?.analysis,
    getConversations: () => store.conversations(),
  };
  const chat = chatFactory ? chatFactory(options) : new Chat(options);
  const evals = createEvals({ store, home: resolvedHome, root, runner: evalRunner ?? containerRunner(env, pricing) });
  let boundPort = port;
  let url = `http://127.0.0.1:${boundPort}`;
  const sockets = new AgentSockets({
    dataDir,
    handler: (request, response, binding) => handle(request, response, binding),
  });
  /** @type {{tasks: ReturnType<typeof createTasks>|null, waiting: ReturnType<typeof createWaiting>|null}} */
  const leadPromptState = { tasks: null, waiting: null };
  const runner = new Runner({
    store,
    chat,
    root,
    home: resolvedHome,
    url,
    custom,
    cliArgs,
    roleCliArgs,
    pricing,
    dataDir,
    piSandbox,
    codexSandbox,
    privatePaths,
    identity,
    sockets,
    leadTaskContext: () => {
      const { tasks, waiting } = leadPromptState;
      if (!tasks || !waiting) throw new Error('Lead task context is not ready');
      return { tasks: tasks.list(), waiting: waiting.list() };
    },
    serviceCode: async () => codeState(loadedCode, await codeSnapshot(root, { configFile })),
    heldForDigest: (conversationId, after, limit) => digestWindow.heldAfter(conversationId, after, limit),
    foldDigestItems: (conversationId, ids, messageId) => digestWindow.foldItems(conversationId, ids, messageId),
  });
  const tasks = createTasks({ store, chat, runner });
  leadPromptState.tasks = tasks;
  // Masking hides the user credential and every live turn credential wherever a transcript shows one.
  const transcripts = new Transcripts({
    dataDir,
    ...transcriptHomes,
    credentials: () => [identity.token, ...identity.agentTokens.keys()],
  });
  const waiting = createWaiting({
    store,
    tasks,
    memberOf: (agentId, conversationId) => memberOf(agentId, conversationId),
    notify: (text, transportId) => chat.send('system', text, 'dm-lead', { transportId }),
  });
  leadPromptState.waiting = waiting;
  const activities = createActivities({ store, tasks });
  const reminders = createReminders({ store, chat, clock });
  const digestWindow = createDigest({
    store,
    chat,
    clock,
    everyMinutes: digestEveryMinutes,
    turnConversation: (agentId) => runner.active.get(agentId)?.conversationId ?? null,
  });
  const contexts = createContexts({ store, runner });
  const pause = createPause({ store, runner });
  const localFiles = createLocalFiles({
    platform,
    home: localFileHome,
    run: runOpen,
    directory: join(dataDir, 'local-open'),
    defaultApp,
  });
  const visuals = createVisuals({
    store,
    runner,
    tasks,
    sendAsUser: (text, conversationId, options) => postMessage('user', text, conversationFor(conversationId), options),
  });
  let stopEventLoopMonitor = null;
  const adapters = ['codex', 'claude', 'pi', 'manual', 'demo', ...Object.keys(custom)];
  // The process ID of a chat turn or an explanation; only a chat turn works in a conversation.
  const withPid = (agent) => {
    const active = runner.running(agent.id);
    return {
      ...agent,
      pid: active?.child?.pid || null,
      activeConversationId: runner.active.get(agent.id)?.conversationId ?? null,
      ...(active?.gatewayRetry && { gatewayRetry: active.gatewayRetry }),
    };
  };
  const agentState = () => store.agents().map(withPid);
  const memberOf = (caller, conversationId) =>
    caller === 'user' || Boolean(store.conversation(conversationId)?.members.includes(caller));
  // An agent sees every identity and status, but assignments, errors and usage only from its own conversations.
  const registryFor = (caller) =>
    agentRegistry()
      .filter((agent) => caller === 'user' || !agent.analysis)
      .map((agent) =>
        caller === 'user'
          ? agent
          : {
              ...agent,
              task: memberOf(caller, agent.conversationId) ? agent.task : null,
              lastError: memberOf(caller, agent.conversationId) ? agent.lastError : null,
              usage: Object.fromEntries(
                Object.entries(agent.usage).filter(([conversationId]) => memberOf(caller, conversationId)),
              ),
            },
      );
  const agentRegistry = () =>
    agentState().map(
      ({
        id,
        role,
        analysis,
        adapter,
        model,
        effort,
        cwd,
        task,
        taskId,
        conversationId,
        status,
        paused,
        pid,
        pending,
        createdAt,
        updatedAt,
        lastError,
        pendingResult,
        gatewayRetry,
        usage,
      }) => ({
        id,
        role,
        ...(analysis && { analysis }),
        adapter,
        model: model ?? null,
        effort: effort ?? null,
        cwd,
        task,
        taskId,
        conversationId,
        status,
        // Who paused the agent and when; the process of a paused turn is Mu's own bookkeeping.
        paused: paused ? { at: paused.at, by: paused.by } : null,
        pid,
        pending,
        createdAt,
        updatedAt,
        lastError,
        hasPendingResult: Boolean(pendingResult),
        ...(gatewayRetry && { gatewayRetry }),
        usage: usage || {},
      }),
    );
  const state = () => ({
    agents: agentState(),
    tasks: tasks.list(),
    waiting: waiting.list(),
    activities: activities.list(),
    reminders: reminders.list(),
    digest: digestWindow.list(),
    conversations: store.conversations(),
    messages: store
      .conversations()
      .flatMap((conversation) => store.messages(300, conversation.id))
      .sort((a, b) => a.id - b.id),
    transport: { ...chat.state },
    adapters,
  });
  // The credential decides who calls; see "Caller identity" in docs/architecture.md.
  // On an agent's socket only that agent's turn credential is accepted. On TCP, a socket-bound
  // credential is refused, so a sandboxed agent's credential is useless outside its socket.
  const authenticate = (request, binding, parsed) => {
    const presented =
      bearer(request) ??
      (request.method === 'GET' && parsed.pathname === '/api/events' ? parsed.searchParams.get('token') : null);
    const caller = identity.resolve(presented);
    if (binding) {
      if (caller?.agentId !== binding.agentId || caller.socket !== true)
        throw bad(`This socket accepts only the turn credential of @${binding.agentId}`, 401);
      return caller.agentId;
    }
    if (!caller)
      throw bad(
        presented
          ? 'Unknown or expired Mu credential. Managed agents receive one per turn in the file named by MU_TOKEN_FILE; the user credential is in the data directory, and the dashboard needs the sign-in link that the service prints at start.'
          : 'Mu needs a credential: the CLI sends the turn credential from MU_TOKEN_FILE or the user credential from the data directory, and the dashboard needs the sign-in link that the service prints at start.',
        401,
      );
    if (caller.socket) throw bad(`The credential of @${caller.agentId} is valid only on its own socket`, 401);
    return caller.agentId ?? 'user';
  };
  // An agent always acts as itself. The user credential acts as the user, or as a manual agent,
  // whose interactive CLI the user runs; a managed agent acts only through its own turn credential.
  const actor = (request, input) => {
    const caller = request.caller;
    if (caller !== 'user') {
      if (input.from !== undefined && input.from !== caller)
        throw bad(`This credential belongs to @${caller}; it cannot act as @${input.from}`, 403);
      return caller;
    }
    // The dashboard always speaks as the user.
    const from = request.headers.origin ? 'user' : (input.from ?? 'user');
    if (from === 'user') return from;
    const agent = store.agent(from);
    if (!agent) throw bad(`Unknown sender @${from}`);
    if (agent.adapter !== 'manual')
      throw bad(`@${from} is a managed ${agent.adapter} agent; it acts only through its own turn credential`, 403);
    return from;
  };
  // A restart is a clean shutdown with RESTART_EXIT_CODE, after which launchd starts the checkout's code again.
  // It waits until the requesting turn has ended, so that turn's message is acknowledged and does not run again.
  let restart = null,
    closing = null;
  const digest = () => codeDigest(root, { configFile });
  const shutdown = (code) => {
    if (!closing)
      app.close().then(
        () => exit(code),
        (error) => {
          console.error(error);
          exit(1);
        },
      );
    return closing;
  };
  const notify = async (conversationId, text) => {
    try {
      await chat.send('system', text, conversationId);
    } catch (error) {
      console.error(`Could not post in ${conversationId}: ${error.message}\n${text}`);
    }
  };
  const notifyBlockedWorker = async (agent) => {
    const reportConversationId = runner.active.get(agent.id)?.conversationId ?? agent.conversationId;
    const reportConversation = store.conversation(reportConversationId);
    const conversationId = reportConversation?.members.includes('lead') ? reportConversationId : 'dm-lead';
    const taskIds = tasks
      .list()
      .filter(
        (task) =>
          task.conversationId === reportConversationId &&
          task.status !== 'verified' &&
          task.agentIds.includes(agent.id),
      )
      .map((task) => task.id);
    const taskText = taskIds.length ? ` on ${taskIds.map((id) => `task \`${id}\``).join(', ')}` : '';
    if (!store.conversation(conversationId)?.members.includes('lead'))
      throw bad('Cannot notify @lead that this worker is blocked because the lead chat is unavailable.', 503);
    try {
      await chat.send(
        'system',
        `@lead Worker ${agent.id} is blocked${taskText}. Read its latest report and decide the next step.`,
        conversationId,
        { transportId: `blocked:${agent.id}:${agent.updatedAt}` },
      );
    } catch (error) {
      throw bad(`Could not notify @lead that @${agent.id} is blocked: ${error.message}`, 503);
    }
  };
  const working = (except) =>
    store
      .agents()
      .filter((agent) => agent.id !== except && runner.running(agent.id))
      .map((agent) => agent.id);
  const finishRestart = async (ended) => {
    // A shutdown for another reason, such as a signal, ended the requesting turn; that is not the requested restart.
    if (closing) return;
    const { requestedBy, conversationId } = restart;
    const mention = requestedBy === 'user' ? '@user' : `@${requestedBy}`;
    let reason = ended === 'timeout' ? `the requesting turn did not end within ${restartWaitMs / 1000} seconds` : null;
    if (!reason)
      try {
        if ((await digest()) !== restart.digest)
          reason = 'its code or configuration changed after the start check passed';
      } catch (error) {
        reason = `its code could not be read again: ${error.message}`;
      }
    if (!reason) {
      try {
        await writeRestartRecord(dataDir, {
          requestedBy,
          conversationId,
          requestedAt: restart.requestedAt,
          previous: { pid: process.pid, startedAt },
        });
      } catch (error) {
        reason = `the restart record could not be written: ${error.message}`;
      }
    }
    if (reason) {
      console.error(`Restart cancelled: ${reason}`);
      restart = null;
      runner.holdTurns = false;
      runner.kick();
      if (conversationId)
        await notify(
          conversationId,
          `${mention} Mu did not restart: ${reason}. It keeps running the code of its last start, and turns run again. Request the restart again to check the current code.`,
        );
      return;
    }
    console.log(`${new Date().toISOString()} Restarting at the request of ${mention}`);
    shutdown(RESTART_EXIT_CODE);
  };
  const scheduleRestart = async (from, conversationId) => {
    if (from !== 'user' && from !== 'lead')
      throw bad('Only the lead and the user restart Mu; workers never restart, stop or signal the service', 403);
    if (!launchd)
      throw bad(
        'This Mu instance was not started by launchd, so nothing would start it again after it exits. Restart it where it runs, or install the launchd agent (see docs/launchd.md).',
        409,
      );
    if (restart)
      throw bad(`A restart requested by @${restart.requestedBy} at ${restart.requestedAt} is already in progress`, 409);
    restart = {
      requestedBy: from,
      conversationId,
      requestedAt: new Date().toISOString(),
      checking: true,
      digest: null,
    };
    try {
      // The start check would fail on this too, but only with what the checked process printed.
      const outdated = await dependencyError(root);
      if (outdated) throw new Error(outdated);
      restart.digest = await digest();
      await startCheck({
        root,
        store,
        dataDir,
        env: { ...env, MU_HOME: resolvedHome, MU_DATA_DIR: dataDir },
        home: resolvedHome,
        node: node.path,
      });
      const replaced = nodeReplacedError(node.path, node.started, launchd.label);
      if (replaced) throw new Error(replaced);
    } catch (error) {
      restart = null;
      throw bad(`Restart refused: ${error.message}`, 409);
    }
    restart.checking = false;
    runner.holdTurns = true;
    // A managed lead asks from inside its own turn, which is a child of this process.
    const requestingTurn = from === 'user' ? null : (runner.active.get(from) ?? null);
    // New turns are held while Mu waits, so the wait has a limit; a turn that outlives it cancels the restart.
    let timer;
    const waited = requestingTurn
      ? Promise.race([
          requestingTurn.done.then(() => 'ended'),
          new Promise((resolveWait) => {
            timer = setTimeout(resolveWait, restartWaitMs, 'timeout');
          }),
        ])
      : Promise.resolve('ended');
    waited
      .then((ended) => {
        clearTimeout(timer);
        return finishRestart(ended);
      })
      .catch((error) => {
        console.error(`Restart failed: ${error.stack || error.message}`);
        shutdown(1);
      });
    return {
      scheduled: true,
      waitingFor: requestingTurn ? `the current turn of @${from}` : null,
      interrupts: working(from),
      conversationId: conversationId ?? null,
    };
  };
  const userOnly = (request, what) => {
    if (request.caller !== 'user') throw bad(`Only the user ${what}`, 403);
  };
  const selfOrUser = (request, id) => {
    if (request.caller !== 'user' && request.caller !== id)
      throw bad(`@${request.caller} cannot use the inbox of @${id}`, 403);
  };
  // A sandboxed agent may start only agents with its own adapter inside its own workspace, so the
  // new agent's sandbox grants nothing its creator lacks.
  const guardCreation = async (from, input) => {
    if (from === 'user') return;
    const creator = store.agent(from);
    if (!SANDBOXED_ADAPTERS.includes(creator.adapter)) return;
    if (input.adapter !== creator.adapter)
      throw bad(`A ${creator.adapter} lead runs in a sandbox and can create only ${creator.adapter} agents`, 403);
    const [workspace, target] = await Promise.all([realpath(creator.cwd), realpath(input.cwd)]);
    if (target !== workspace && !target.startsWith(`${workspace}/`))
      throw bad(`A ${creator.adapter} lead can create agents only inside its own workspace ${workspace}`, 403);
  };
  const conversationFor = (id, from = 'user') => {
    if (typeof id !== 'string') throw bad('conversationId must be a string');
    const conversation = store.conversation(id);
    if (!conversation) throw bad(`Unknown conversation ${id}`, 404);
    if (from !== 'user' && !conversation.members.includes(from)) throw bad(`@${from} is not a member of ${id}`, 403);
    return conversation;
  };
  /**
   * @param {unknown} references
   * @param {string} from
   * @returns {import('./uploads.mjs').StoredUploadReference[]}
   */
  const resolveForwardedFiles = (references, from) => {
    if (!Array.isArray(references) || !references.length || references.length > MAX_MESSAGE_FILES)
      throw bad(`attachFrom must be a list of 1–${MAX_MESSAGE_FILES} message file references`);
    /** @type {import('./uploads.mjs').StoredUploadReference[]} */
    const files = [];
    const seen = new Set();
    for (const reference of references) {
      if (typeof reference !== 'object' || reference === null || Array.isArray(reference))
        throw bad('Each attachFrom entry must name a message and optional file index');
      /** @type {Record<string, unknown>} */
      const selector = reference;
      const messageId = selector.messageId;
      const rawIndex = selector.index;
      if (
        Object.keys(selector).some((key) => !['messageId', 'index'].includes(key)) ||
        typeof messageId !== 'number' ||
        !Number.isSafeInteger(messageId) ||
        messageId < 1
      )
        throw bad('Each attachFrom entry must name a positive message ID and optional file index');
      /** @type {number | undefined} */
      let selectedIndex;
      if (rawIndex !== undefined) {
        if (
          typeof rawIndex !== 'number' ||
          !Number.isSafeInteger(rawIndex) ||
          rawIndex < 1 ||
          rawIndex > MAX_MESSAGE_FILES
        )
          throw bad('Each attachFrom entry must name a positive message ID and optional file index');
        selectedIndex = rawIndex;
      }
      const source = store.message(messageId);
      if (!source || !memberOf(from, source.conversationId)) throw bad(`Unknown message ${messageId}`, 404);
      const sourceFiles = source.files ?? [];
      if (!sourceFiles.length) throw bad(`Message ${messageId} has no files`, 404);
      if (selectedIndex !== undefined && selectedIndex > sourceFiles.length)
        throw bad(
          `Message ${messageId} has ${sourceFiles.length} files; attachFrom index must be 1–${sourceFiles.length}`,
          404,
        );
      const selected = selectedIndex === undefined ? sourceFiles : [sourceFiles[selectedIndex - 1]];
      for (const file of selected) {
        if (
          !file ||
          file.unavailable ||
          typeof file.name !== 'string' ||
          !Number.isSafeInteger(file.bytes) ||
          file.bytes < 0 ||
          typeof file.key !== 'string'
        )
          throw bad(`A file on message ${messageId} is not available`, 404);
        const path = uploads.resolve(file.key);
        if (seen.has(file.key)) throw bad('A stored file can be attached only once');
        seen.add(file.key);
        const image = source.images?.find((candidate) => candidate.key === file.key);
        files.push({
          name: file.name,
          bytes: file.bytes,
          key: file.key,
          path,
          ...(image && {
            image: { type: image.type, width: image.width, height: image.height, bytes: image.bytes },
          }),
        });
        if (files.length > MAX_MESSAGE_FILES) throw bad(`A message holds at most ${MAX_MESSAGE_FILES} files`);
      }
    }
    return files;
  };
  const validateMembers = (members) => {
    if (!Array.isArray(members) || members.length > 50 || !members.every((member) => typeof member === 'string'))
      throw bad('members must be an array of at most 50 agent IDs');
    for (const member of members)
      if (store.agent(member)?.analysis) throw bad('Analysis workers only participate in their private chat', 403);
    for (const member of members)
      if (member !== 'user' && !store.agent(member)) throw bad(`Unknown member @${member}; register the agent first`);
    return [...new Set(members)];
  };
  // A user message that no agent will process gets a visible notice instead of silence.
  // The notice names agents without @ so that it does not wake anyone.
  const deliveryNotice = (conversation, message) => {
    const members = conversation.members.filter((id) => id !== 'user');
    const recipients =
      conversation.kind === 'direct' || message.mentions.includes('all')
        ? members
        : members.filter((id) => message.mentions.includes(id));
    if (!recipients.length)
      return `@user Message #${message.id} reached no agent. In a room, only the members it mentions receive a message. Send it again and mention a member, for example the lead, or all members.`;
    const agents = recipients.map((id) => store.agent(id)).filter(Boolean);
    const parked = agents.filter((agent) => ['stopped', 'error'].includes(agent.status));
    const paused = agents.filter((agent) => agent.paused && !parked.includes(agent));
    if (!parked.length && !paused.length) return null;
    const parkedNames = parked.map((agent) => `${agent.id} (${agent.status})`).join(', ');
    const pausedNames = paused.map((agent) => agent.id).join(', ');
    const pausedNote = `${pausedNames} ${paused.length === 1 ? 'is' : 'are'} paused and ${paused.length === 1 ? 'takes' : 'take'} it after Continue, from ${paused.length === 1 ? 'its card' : 'their cards'} or the Continue button at the top.`;
    if (!parked.length) return `@user Message #${message.id} is queued: ${pausedNote}`;
    return `@user Message #${message.id} is queued, but nobody will process it now: ${parkedNames} ${parked.length === 1 ? 'does' : 'do'} not run turns until resumed. Ask the lead to take over the request, or resume the agent from its card.${paused.length ? ` ${pausedNote}` : ''}`;
  };
  // Sends a message of the user or an agent to the chat; Mu's own notices, from system, go to chat.send. A managed
  // agent that posts from its turn in another conversation wrote the message in that turn's session, which is the
  // session that explains it (see "Full context of a message" in docs/architecture.md), so the message records it.
  const sendAs = (from, text, conversationId, meta = {}) => {
    const turn = from === 'user' ? null : runner.active.get(from);
    // eslint-disable-next-line no-restricted-syntax -- the one place where an author's message goes to the chat
    return chat.send(from, text, conversationId, { ...meta, ...(turn && { turnConversationId: turn.conversationId }) });
  };
  // Posts a chat message with the checks of a message typed in the chat; the user's comments on a visual take the
  // same way. `wake` names a stopped agent that the message is for: it runs turns again once the message is in the chat,
  // as when its card is resumed, so the message gets no notice that nobody will process it. Answers `notice` with the
  // text of the notice, for a caller whose user does not read the conversation.
  const postMessage = async (from, text, conversation, { wake = null, attachment = undefined, meta = {} } = {}) => {
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      Buffer.byteLength(text) > MAX_MESSAGE_BYTES ||
      IRC_CONTROL.test(text)
    )
      throw bad(`Chat text must contain 1–${MAX_MESSAGE_BYTES} UTF-8 bytes and cannot contain IRC control delimiters`);
    for (const mention of mentions(text)) {
      if (!['user', 'all'].includes(mention) && !store.agent(mention))
        throw bad(`Unknown mention @${mention}; register the agent first`);
      if (!['user', 'all'].includes(mention) && !conversation.members.includes(mention))
        throw bad(`@${mention} is not in this conversation; invite the agent to the room first`);
      // A stopped (retired) agent never runs a turn, so a report that mentions it reaches nobody. Failed agents can be resumed, so they stay mentionable.
      if (from !== 'user' && store.agent(mention)?.status === 'stopped')
        throw bad(
          `@${mention} is stopped and cannot receive messages; address a live agent, such as the agent that assigned the work, or write the agent's id in a code span`,
        );
    }
    if (!chat.state.connected) throw bad(chat.state.error || 'IRC unavailable', 503);
    let message;
    try {
      message = await sendAs(from, text.trim(), conversation.id, { ...meta, ...(attachment && { attachment }) });
    } catch (error) {
      if (!chat.state.connected) throw bad(chat.state.error || error.message || 'IRC unavailable', 503);
      throw error;
    }
    // Checked and changed in one step: an agent that another request already woke is running, and keeps its status.
    let woken = false;
    if (wake && store.agent(wake)?.status === 'stopped') {
      store.updateAgent(wake, { status: 'idle' });
      runner.kick();
      woken = true;
    }
    const notice = from === 'user' ? deliveryNotice(conversation, message) : null;
    if (notice) {
      try {
        await chat.send('system', notice, conversation.id);
      } catch (error) {
        // A caller that keeps its own record of what it sent needs the message that is in the chat.
        throw Object.assign(
          bad(`Message #${message.id} was saved, but its delivery notice could not be posted: ${error.message}`, 503),
          { saved: message },
        );
      }
    }
    return { message, notice, woken };
  };
  // Question IDs whose answer is on its way to IRC: the message is recorded only once IRC confirms it, so a second
  // click in that time would not find the first answer.
  const answering = new Set();
  const answerChoice = async (id, choice) => {
    const question = store.message(id);
    if (!question) throw bad(`Unknown message ${id}`, 404);
    if (!question.choices) throw bad(`Message #${id} offers no choices`);
    if (typeof choice !== 'string' || !question.choices.includes(choice))
      throw bad(`choice must be one of the labels of message #${id}: ${question.choices.join(', ')}`);
    if (answering.has(id) || store.answerTo(question))
      throw bad(`Message #${id} is already answered; write a reply to change the answer`, 409);
    const conversation = conversationFor(question.conversationId);
    answering.add(id);
    try {
      return (
        await postMessage('user', answerText(question, choice, conversation.kind === 'direct'), conversation, {
          meta: { answers: id, choice },
        })
      ).message;
    } finally {
      answering.delete(id);
    }
  };
  const syncConversation = async (conversation) => {
    try {
      await chat.syncConversation(conversation);
    } catch (error) {
      throw bad(
        `Conversation ${conversation.id} is saved, but IRC membership could not be established: ${error.message}`,
        503,
      );
    }
  };
  const pulls = createPulls({
    store,
    runner,
    github,
    pullModels,
    workspaces: pullWorkspaces,
    adapters: MODEL_ADAPTERS.filter((adapter) => installed(adapter) && (adapter !== 'pi' || platform === 'darwin')),
    register: async (input) => {
      if (!chat.state.connected) throw bad(chat.state.error || 'IRC unavailable', 503);
      const misplaced = sandboxedWorkspaceError(input.adapter, input.cwd);
      if (misplaced) throw bad(misplaced);
      store.createAgent({ ...input, analysis: true, task: '' });
      await syncConversation(store.conversation(input.conversationId));
    },
    post: (text, id, options = {}) => postMessage('user', text, conversationFor(id), options),
  });
  const dashboard = createDashboardStream({
    sources: {
      agents: {
        list: agentState,
        get: (id) => {
          const agent = store.agent(id);
          return agent && withPid(agent);
        },
      },
      tasks: { list: () => tasks.list(), get: (id) => tasks.find(id) },
      // Both lists are short. An activity change always names the whole list, because a move renumbers its lane.
      waiting: { list: () => waiting.list(), get: (id) => waiting.list().find((card) => card.id === id) ?? null },
      activities: {
        list: () => activities.list(),
        get: (id) => activities.list().find((activity) => activity.id === id) ?? null,
      },
      conversations: { list: () => store.conversations(), get: (id) => store.conversation(id) },
      // A visual's record only; the viewer loads the content of the version it shows.
      visuals: { list: () => visuals.list(), get: (id) => visuals.find(id) },
      // Only pending reminders; a delivered or cancelled one leaves the list.
      reminders: { list: () => reminders.list(), get: (id) => reminders.find(id) },
      // Only held items; a posted one leaves the list.
      digest: { list: () => digestWindow.list(), get: (id) => digestWindow.find(id) },
      // The contexts being written and the failed ones; a written one is sent once as it is written, and a dashboard that
      // connects later reads it with its message, as the history pages carry it.
      contexts: {
        list: () => contexts.list(),
        get: (id) => contexts.find(id),
        final: (/** @type {{ id: string, status: string }} */ context) => context.status === 'ready',
      },
    },
    lastMessageIds: () => store.lastMessageIds(),
    transport: () => ({ ...chat.state }),
    adapters,
  });
  store.on('change', (changes) => dashboard.change(changes));
  store.on('message', (message) => {
    dashboard.message(message);
    runner.kick();
  });
  chat.on('change', () => dashboard.transportChanged());
  const handle = async (request, response, binding = null) => {
    try {
      const parsed = new URL(request.url, url);
      const pathname = parsed.pathname;
      // The frames of visuals and attachments are sandboxed into an opaque origin, so the browser marks their requests
      // for their own files as cross-site, with the origin "null". Those files are public code and hold no data.
      const frameAsset = request.method === 'GET' ? frameAssetOf(pathname) : null;
      if (binding) {
        if (request.headers.origin) throw bad('Browser requests are not accepted on an agent socket', 403);
      } else {
        const allowedHosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`];
        if (!allowedHosts.includes(request.headers.host)) throw bad('Host must be the local Mu address', 403);
        if (!frameAsset) {
          if (request.headers.origin && !allowedHosts.map((host) => `http://${host}`).includes(request.headers.origin))
            throw bad('Requests from other browser origins are not allowed', 403);
          if (request.headers['sec-fetch-site'] === 'cross-site') throw bad('Cross-site requests are not allowed', 403);
        }
      }
      if (pathname.startsWith('/api/')) request.caller = authenticate(request, binding, parsed);
      else if (binding) throw bad('Not found', 404);
      if (
        request.caller &&
        request.caller !== 'user' &&
        store.agent(request.caller)?.analysis &&
        !pathname.startsWith('/api/pulls/runs/')
      )
        throw bad(
          'Analysis workers may only read their PR and publish analysis steps. Reply in the analysis chat through the final response.',
          403,
        );
      if (request.method === 'GET' && (pathname === '/api/state' || pathname === '/api/events'))
        userOnly(
          request,
          'reads the whole workspace state, which includes every private chat; agents use agents, task list, room list and history',
        );
      if (request.method === 'GET' && pathname === '/api/state') return send(response, 200, state());
      if (pathname === '/api/pulls' || pathname.startsWith('/api/pulls/'))
        return await pulls.handle({ request, response, parsed, body, send, userOnly });
      if (pathname === '/api/evals' || pathname.startsWith('/api/evals/')) {
        userOnly(request, 'runs and reads private model evaluations');
        if (request.method === 'GET' && pathname === '/api/evals') return send(response, 200, await evals.catalog());
        if (request.method === 'GET' && pathname === '/api/evals/runs')
          return send(response, 200, evals.list(parsed.searchParams.get('before')));
        const match = /^\/api\/evals\/runs\/(\d+)$/.exec(pathname);
        if (request.method === 'GET' && match) return send(response, 200, evals.details(Number(match[1])));
        if (request.method === 'POST' && pathname === '/api/evals/estimate')
          return send(response, 200, await evals.estimate(await body(request)));
        if (request.method === 'POST' && pathname === '/api/evals/runs')
          return send(response, 202, await evals.start(await body(request)));
        throw bad('Unknown eval route', 404);
      }
      if (request.method === 'GET' && pathname === '/api/agents')
        return send(response, 200, registryFor(request.caller));
      if (request.method === 'GET' && pathname === '/api/conversations')
        return send(
          response,
          200,
          store.conversations().filter((conversation) => memberOf(request.caller, conversation.id)),
        );
      if (request.method === 'POST' && pathname === '/api/conversations') {
        const input = await body(request),
          from = actor(request, input);
        const members = validateMembers(input.members || []);
        if (input.kind === 'direct') {
          const other = members.filter((member) => member !== 'user');
          if (other.length !== 1 || from !== 'user')
            throw bad('A direct conversation contains the user and one registered agent');
          const conversation = store.ensureDirect(other[0]);
          await syncConversation(conversation);
          return send(response, 200, conversation);
        }
        if (input.kind !== 'room') throw bad('kind must be room or direct');
        const id = input.id || `room-${randomUUID().slice(0, 8)}`;
        if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id) || id === 'common' || id.startsWith('dm-'))
          throw bad('Room id must use 1–32 lowercase letters, digits or hyphens; common and dm- IDs are reserved');
        if (store.conversation(id)) throw bad(`Conversation ${id} already exists`, 409);
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80)
          throw bad('Room name must contain 1–80 characters');
        if (input.sourceConversationId !== undefined) conversationFor(input.sourceConversationId, from);
        if (!chat.state.connected) throw bad(chat.state.error || 'IRC unavailable', 503);
        const conversation = store.createConversation({
          id,
          kind: 'room',
          name: input.name.trim(),
          members: [...members, from],
          createdBy: from,
          ...(input.sourceConversationId !== undefined ? { sourceConversationId: input.sourceConversationId } : {}),
        });
        await syncConversation(conversation);
        return send(response, 201, conversation);
      }
      if (request.method === 'GET' && pathname === '/api/search') {
        const { searchParams } = parsed;
        const match = matchExpression(searchParams.get('q'));
        const limit = searchLimit(searchParams.get('limit') ?? undefined);
        const since = searchParams.has('since') ? searchInstant(searchParams.get('since'), 'since') : undefined;
        const until = searchParams.has('until') ? searchInstant(searchParams.get('until'), 'until') : undefined;
        if (since !== undefined && until !== undefined && since > until) throw bad('since must not be after until');
        let conversationIds = null;
        if (searchParams.has('conversation'))
          conversationIds = [conversationFor(searchParams.get('conversation'), request.caller).id];
        else if (request.caller !== 'user')
          conversationIds = store
            .conversations()
            .filter((conversation) => memberOf(request.caller, conversation.id))
            .map((conversation) => conversation.id);
        return send(response, 200, { results: store.search(match, { conversationIds, since, until, limit }) });
      }
      const conversationMatch = pathname.match(/^\/api\/conversations\/([a-z][a-z0-9-]{0,31})\/(members|messages)$/);
      if (conversationMatch) {
        const [, id, action] = conversationMatch;
        if (request.method === 'GET' && action === 'messages') {
          conversationFor(id, request.caller);
          const limit = Number(parsed.searchParams.get('limit') || 300);
          const before = parsed.searchParams.has('before') ? Number(parsed.searchParams.get('before')) : undefined;
          const after = parsed.searchParams.has('after') ? Number(parsed.searchParams.get('after')) : undefined;
          if (
            !Number.isSafeInteger(limit) ||
            limit < 1 ||
            limit > 1000 ||
            (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) ||
            (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) ||
            (before !== undefined && after !== undefined)
          )
            throw bad(
              'limit must be 1–1000; before must be a positive message ID, or after a message ID or 0, not both',
            );
          return send(response, 200, {
            messages: after === undefined ? store.messages(limit, id, before) : store.messagesAfter(id, after, limit),
          });
        }
        if (request.method === 'POST' && action === 'members') {
          const input = await body(request),
            from = actor(request, input);
          const conversation = conversationFor(id, from);
          if (conversation.kind !== 'room') throw bad('Only task rooms can invite additional members');
          const updated = store.addMembers(id, validateMembers(input.members));
          await syncConversation(updated);
          return send(response, 200, updated);
        }
      }
      if (request.method === 'GET' && pathname === '/api/events') {
        const lastEventId = request.headers['last-event-id'];
        dashboard.connect(response, Array.isArray(lastEventId) ? lastEventId[0] : lastEventId);
        return;
      }
      if (request.method === 'POST' && pathname === '/api/uploads') {
        userOnly(request, 'can upload files');
        const header = request.headers['x-file-name'];
        if (typeof header !== 'string') throw bad('X-File-Name must contain the URL-encoded file name');
        const name = uploadName(header);
        const file = await uploads.stage(await binaryBody(request, MAX_UPLOAD_BYTES), name);
        return send(response, 201, { id: file.id });
      }
      const uploadMatch = pathname.match(/^\/api\/uploads\/([0-9a-f-]{36})$/i);
      if (request.method === 'DELETE' && uploadMatch) {
        userOnly(request, 'can remove staged uploads');
        await uploads.discard(uploadMatch[1]);
        return send(response, 200, { deleted: true });
      }
      const messageMatch = pathname.match(/^\/api\/messages\/([1-9]\d{0,15})$/);
      if (request.method === 'GET' && messageMatch) {
        const message = store.message(Number(messageMatch[1]));
        if (!message || !memberOf(request.caller, message.conversationId))
          throw bad(`Unknown message ${messageMatch[1]}`, 404);
        return send(response, 200, message);
      }
      const attachmentMatch = pathname.match(/^\/api\/messages\/([1-9]\d{0,15})\/attachment$/);
      if (request.method === 'GET' && attachmentMatch) {
        const message = store.message(Number(attachmentMatch[1]));
        if (!message || !memberOf(request.caller, message.conversationId))
          throw bad(`Unknown message ${attachmentMatch[1]}`, 404);
        if (!message.attachment) throw bad(`Message ${message.id} has no attachment`, 404);
        return send(response, 200, { ...message.attachment, html: store.attachmentHtml(message.id) });
      }
      const imageMatch = pathname.match(/^\/api\/messages\/([1-9]\d{0,15})\/images\/([1-9]\d{0,2})$/);
      if (request.method === 'GET' && imageMatch) {
        const message = store.message(Number(imageMatch[1]));
        if (!message || !memberOf(request.caller, message.conversationId))
          throw bad(`Unknown message ${imageMatch[1]}`, 404);
        const position = Number(imageMatch[2]);
        const image = message.images?.[position - 1];
        if (!image) throw bad(`Message ${message.id} has no image ${position}`, 404);
        const data = store.messageImage(message.id, position);
        if (!data) throw bad(`Message ${message.id} has no image data at position ${position}`, 404);
        return sendImage(response, message.id, position, image.type, data);
      }
      const fileMatch = pathname.match(/^\/api\/messages\/([1-9]\d{0,15})\/files\/([1-9]\d{0,2})$/);
      if (request.method === 'GET' && fileMatch) {
        const message = store.message(Number(fileMatch[1]));
        if (!message || !memberOf(request.caller, message.conversationId))
          throw bad(`Unknown message ${fileMatch[1]}`, 404);
        const file = message.files?.[Number(fileMatch[2]) - 1];
        if (!file) throw bad(`Message ${message.id} has no file ${fileMatch[2]}`, 404);
        const data = file.key ? await uploads.read(file.key) : file.path ? await uploads.readPath(file.path) : null;
        if (!data) throw bad(`Message ${message.id} has no stored file ${fileMatch[2]}`, 404);
        return sendFile(response, file, data);
      }
      if (request.method === 'POST' && pathname === '/api/messages') {
        const input = await body(request, MAX_MESSAGE_BODY_BYTES + MAX_IMAGES_BODY_BYTES);
        const from = actor(request, input);
        if (request.headers.origin && input.conversationId === undefined)
          throw bad('Select a conversation before sending. Refresh the dashboard if it is out of date.');
        const conversation = conversationFor(input.conversationId ?? 'common', from);
        const attachment = input.attachment === undefined ? undefined : validateAttachment(input.attachment);
        if (input.uploads !== undefined) userOnly(request, 'can attach uploaded files');
        const staged = input.uploads === undefined ? [] : uploads.references(input.uploads);
        const images = input.images === undefined ? [] : validateImages(input.images);
        const forwarded = input.attachFrom === undefined ? [] : resolveForwardedFiles(input.attachFrom, from);
        if (staged.length + images.length + forwarded.length > MAX_MESSAGE_FILES)
          throw bad(`A message holds at most ${MAX_MESSAGE_FILES} files`);
        let attached = [];
        const files = [];
        const messageImages = [];
        const generatedImageFiles = [];
        try {
          attached = await uploads.attach(staged);
          let imageCount = 0;
          for (const file of attached) {
            if (file.image && imageCount < MAX_IMAGES) {
              imageCount += 1;
              files.push(file);
              messageImages.push({ ...file.image, key: file.key, path: file.path, name: file.name });
            } else if (file.image) {
              const { image: _image, ...genericFile } = file;
              files.push(genericFile);
            } else files.push(file);
          }
          for (const [index, image] of images.entries()) {
            const file = await uploads.write(image.data, `Image ${index + 1}.${IMAGE_TYPES[image.type].extension}`);
            generatedImageFiles.push(file);
            if (imageCount < MAX_IMAGES) {
              imageCount += 1;
              files.push(file);
              messageImages.push({ ...image, key: file.key, path: file.path, name: file.name });
            } else {
              const { image: _image, ...genericFile } = file;
              files.push(genericFile);
            }
          }
          for (const file of forwarded) {
            if (file.image && imageCount < MAX_IMAGES) {
              imageCount += 1;
              files.push(file);
              messageImages.push({ ...file.image, key: file.key, path: file.path, name: file.name });
            } else if (file.image) {
              const { image: _image, ...genericFile } = file;
              files.push(genericFile);
            } else files.push(file);
          }
          /** @type {Record<string, any>} */
          let meta = {
            ...(messageImages.length && { images: messageImages }),
            ...(files.length && { files }),
          };
          if (input.choices !== undefined) {
            // The user answers by a click, and only an agent asks; the user's own message is already the answer.
            if (from === 'user') throw bad('Only an agent offers choices; they ask the user');
            meta = { ...meta, choices: validChoices(input.choices) };
          }
          if (from === 'user') {
            const questionId = choiceReplyId(input.text);
            const question = questionId === null ? null : store.message(questionId);
            if (
              question?.choices &&
              question.conversationId === conversation.id &&
              !answering.has(questionId) &&
              !store.answerTo(question)
            )
              meta = { ...meta, answers: questionId };
          }
          const posted = await postMessage(from, input.text, conversation, { attachment, meta });
          uploads.consume(staged.map((file) => file.id));
          return send(response, 201, posted.message);
        } catch (error) {
          if (error.saved) {
            uploads.consume(staged.map((file) => file.id));
            if (files.length) return send(response, 201, { ...error.saved, deliveryNoticeError: error.message });
          }
          await uploads.restore(attached);
          await Promise.all(generatedImageFiles.map((file) => rm(file.path)));
          throw error;
        }
      }
      const choiceMatch = pathname.match(/^\/api\/messages\/([1-9]\d{0,15})\/choice$/);
      if (request.method === 'POST' && choiceMatch) {
        const input = await body(request);
        if (actor(request, input) !== 'user') throw bad('Only the user answers a choice', 403);
        return send(response, 201, await answerChoice(Number(choiceMatch[1]), input.choice));
      }
      if (request.method === 'POST' && pathname === '/api/agents') {
        const input = await body(request);
        const from = actor(request, input);
        if (request.headers.origin && input.conversationId === undefined)
          throw bad('Select an assignment conversation before launching. Refresh the dashboard if it is out of date.');
        if (from !== 'user' && store.agent(from).role !== 'lead')
          throw bad('Only the user and the team lead can create agents', 403);
        if (
          typeof input.id !== 'string' ||
          !/^[a-z][a-z0-9-]{0,23}$/.test(input.id) ||
          ['user', 'all', 'system', 'mu-observer'].includes(input.id)
        )
          throw bad(
            'Agent id must start with a lowercase letter, contain lowercase letters, digits or hyphens, and be at most 24 characters',
          );
        if (!['lead', 'worker'].includes(input.role)) throw bad('Role must be lead or worker');
        if ((input.role === 'lead') !== (input.id === 'lead'))
          throw bad('The team lead must have id lead; workers must use a different id');
        if (!adapters.includes(input.adapter)) throw bad(`Unknown adapter ${input.adapter}`);
        if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd))
          throw bad('cwd must be an absolute directory path');
        try {
          if (!(await stat(input.cwd)).isDirectory()) throw new Error('not a directory');
        } catch {
          throw bad('cwd must be an existing directory');
        }
        if (input.model !== undefined) {
          const error = modelError(input.adapter, input.model);
          if (error) throw bad(error);
        }
        if (input.effort !== undefined) {
          const error = effortError(input.adapter, input.effort);
          if (error) throw bad(error);
        }
        if (input.adapter === 'pi' && platform !== 'darwin')
          throw bad(`The pi adapter needs the macOS Seatbelt sandbox, which is not available on ${platform}`);
        if (input.model === undefined && MODEL_REQUIRED_ADAPTERS.includes(input.adapter))
          throw bad(`The ${input.adapter} adapter needs a model; pass one such as provider/model-id`);
        const misplaced = sandboxedWorkspaceError(input.adapter, input.cwd);
        if (misplaced) throw bad(misplaced);
        const task = input.task || '';
        if (typeof task !== 'string' || task.length > 1800)
          throw bad('Task must be a string of at most 1800 characters');
        if (store.agent(input.id)) throw bad(`Agent @${input.id} already exists`, 409);
        await guardCreation(from, input);
        const conversationId = input.conversationId ?? (from === 'user' ? `dm-${input.id}` : 'common');
        let conversation;
        if (conversationId === `dm-${input.id}`) {
          if (from !== 'user')
            throw bad('Create a task room before assigning a worker; its direct chat belongs to the user');
        } else {
          conversation = conversationFor(conversationId, from);
          if (conversation.kind === 'direct')
            throw bad(
              'Create a task room to assign work to another agent; direct chats contain only the user and their agent',
            );
        }
        if (input.taskId !== undefined && input.taskTitle !== undefined)
          throw bad('Choose an existing taskId or a new taskTitle, not both');
        const trackedAssignment = input.taskId !== undefined || input.taskTitle !== undefined;
        if (input.role === 'worker' && task.trim() && !trackedAssignment)
          throw bad('Create or select a task before assigning initial work');
        let existingTask;
        if (trackedAssignment) {
          if (
            input.role !== 'worker' ||
            !conversation ||
            conversation.kind !== 'room' ||
            !conversation.members.includes('lead')
          )
            throw bad('Tracked initial work requires a task room containing the team lead');
          if (
            input.taskTitle !== undefined &&
            (typeof input.taskTitle !== 'string' || !input.taskTitle.trim() || Buffer.byteLength(input.taskTitle) > 160)
          )
            throw bad('Task title must contain 1–160 UTF-8 bytes');
          if (input.taskId !== undefined) {
            if (typeof input.taskId !== 'string') throw bad('taskId must be a string');
            existingTask = tasks.get(input.taskId);
            if (existingTask.conversationId !== conversationId || existingTask.status !== 'active')
              throw bad('Select an active task in the assignment room');
          }
        }
        if (!chat.state.connected) throw bad(chat.state.error || 'IRC unavailable', 503);
        try {
          await chat.connect(input.id);
        } catch (error) {
          if (!chat.state.connected) throw bad(chat.state.error || error.message || 'IRC unavailable', 503);
          throw error;
        }
        store.transaction(() => {
          store.createAgent({
            id: input.id,
            role: input.role,
            adapter: input.adapter,
            ...(input.model === undefined ? {} : { model: input.model }),
            ...(input.effort === undefined ? {} : { effort: input.effort }),
            cwd: resolve(input.cwd),
            task,
            conversationId,
          });
          if (conversation?.kind === 'room') conversation = store.addMembers(conversationId, [input.id]);
          else conversation = store.conversation(conversationId);
          if (trackedAssignment) {
            const tracked = existingTask
              ? tasks.update(existingTask.id, { agentIds: [...existingTask.agentIds, input.id] }, from)
              : tasks.create({ title: input.taskTitle, description: task, conversationId, agentIds: [input.id] }, from);
            store.updateAgent(input.id, { taskId: tracked.id });
          }
        });
        await syncConversation(store.conversation(`dm-${input.id}`));
        await syncConversation(conversation);
        if (task.trim()) {
          try {
            await sendAs(from, `@${input.id}\n\n${task}`, conversationId);
          } catch (error) {
            store.updateAgent(input.id, {
              status: 'error',
              lastError: `Registered, but assignment was not confirmed: ${error.message}`,
            });
            throw bad(
              `Agent @${input.id} was registered but assignment failed. Inspect its status before retrying.`,
              503,
            );
          }
        }
        return send(response, 201, store.agent(input.id));
      }
      const transcriptMatch = pathname.match(/^\/api\/agents\/([a-z][a-z0-9-]{0,23})\/transcript(\/entry)?$/);
      if (transcriptMatch) {
        // A sandboxed lead or worker must not read, through Mu, the harness files its sandbox denies; see "Agent transcripts" in docs/architecture.md.
        userOnly(request, 'reads agent transcripts, which hold every prompt, tool call and command output of an agent');
        if (request.method !== 'GET') throw bad('Transcripts are read-only', 405);
        const agent = store.agent(transcriptMatch[1]);
        if (!agent) throw bad(`Unknown agent @${transcriptMatch[1]}`, 404);
        const conversationId = parsed.searchParams.get('conversation');
        if (!conversationId) throw bad('conversation is required');
        if (!store.conversation(conversationId)) throw bad(`Unknown conversation ${conversationId}`, 404);
        const integer = (name, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = undefined } = {}) => {
          const raw = parsed.searchParams.get(name);
          if (raw === null) {
            if (fallback === undefined) throw bad(`${name} is required`);
            return fallback;
          }
          if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max)
            throw bad(`${name} must be an integer from ${min} to ${max}`);
          return Number(raw);
        };
        if (transcriptMatch[2])
          return send(
            response,
            200,
            await transcripts.entry(
              agent,
              conversationId,
              integer('turn'),
              integer('entry'),
              parsed.searchParams.get('ref'),
            ),
          );
        return send(
          response,
          200,
          await transcripts.page(agent, conversationId, {
            before: integer('before', { fallback: null }),
            limit: integer('limit', { min: 1, max: 50, fallback: 5 }),
          }),
        );
      }
      if (request.method === 'GET' && pathname === '/api/brag') {
        userOnly(request, 'reads the brag doc');
        return send(response, 200, await readBrag(join(dataDir, 'brag')));
      }
      if (request.method === 'POST' && pathname === '/api/home/init') {
        const input = await body(request);
        for (const key of Object.keys(input))
          if (!['from', 'dryRun', 'accept', 'adopt'].includes(key)) throw bad(`Unknown home init option ${key}`);
        if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') throw bad('dryRun must be a boolean');
        if (input.accept !== undefined && typeof input.accept !== 'string') throw bad('accept must be a string');
        if (input.adopt !== undefined && typeof input.adopt !== 'boolean') throw bad('adopt must be a boolean');
        if (input.accept !== undefined && !DEFAULTS.includes(input.accept))
          throw bad('--accept must name a shipped role file');
        const from = actor(request, input);
        if (from !== 'user' && store.agent(from)?.role !== 'lead')
          throw bad('Only the user and the team lead may initialize Mu home; workers are refused', 403);
        if (from !== 'user' && (input.accept !== undefined || input.adopt === true))
          throw bad('Only the user may use --accept or --adopt when initializing Mu home', 403);
        try {
          return send(
            response,
            200,
            await initializeHome({
              env: homeEnv,
              home: resolvedHome,
              root,
              dryRun: Boolean(input.dryRun),
              accept: input.accept,
              adopt: Boolean(input.adopt),
            }),
          );
        } catch (error) {
          throw bad(`Mu home initialization failed: ${error.message}`, 409);
        }
      }
      if (request.method === 'GET' && pathname === '/api/service') {
        let homeStatus;
        try {
          homeStatus = await homeState({ home: resolvedHome, root, env: homeEnv });
        } catch (error) {
          homeStatus = { error: error.message };
        }
        return send(response, 200, {
          pid: process.pid,
          startedAt,
          root,
          home: homeStatus,
          launchd,
          code: codeState(loadedCode, await codeSnapshot(root, { configFile })),
          restart: restart && {
            requestedBy: restart.requestedBy,
            requestedAt: restart.requestedAt,
            conversationId: restart.conversationId ?? null,
            checking: restart.checking,
          },
        });
      }
      if (request.method === 'POST' && pathname === '/api/service/restart') {
        const input = await body(request),
          from = actor(request, input);
        const conversationId =
          input.conversationId === undefined ? undefined : conversationFor(input.conversationId, from).id;
        return send(response, 202, await scheduleRestart(from, conversationId));
      }
      if (await tasks.handle({ request, response, pathname, body, send, actor })) return;
      if (await waiting.handle({ request, response, pathname, body, send, actor })) return;
      if (await activities.handle({ request, response, pathname, body, send, actor })) return;
      if (await reminders.handle({ request, response, pathname, body, send, actor })) return;
      if (await digestWindow.handle({ request, response, pathname, body, send, actor })) return;
      if (await contexts.handle({ request, response, pathname, body, send, actor })) return;
      if (await pause.handle({ request, response, pathname, body, send, actor })) return;
      if (await localFiles.handle({ request, response, pathname, body, send, userOnly })) return;
      if (await visuals.handle({ request, response, pathname, body, send, actor })) return;
      const match = pathname.match(/^\/api\/agents\/([a-z][a-z0-9-]{0,23})(?:\/(stop|inbox|ack))?$/);
      if (match) {
        const [, id, action] = match;
        if (!store.agent(id)) throw bad(`Unknown agent @${id}`, 404);
        if (store.agent(id).analysis) userOnly(request, 'controls a PR analysis worker');
        if (request.method === 'PATCH' && !action) {
          const input = await body(request),
            patch = {};
          const from = actor(request, input);
          const current = store.agent(id);
          if (store.agent(id).analysis && Object.keys(input).some((key) => !['from', 'status'].includes(key)))
            throw bad('Analysis workers have a fixed configuration', 403);
          for (const key of Object.keys(input))
            if (!['from', 'status', 'task', 'adapter', 'model', 'cwd', 'effort', 'newSession'].includes(key))
              throw bad(`Agent field ${key} cannot be changed`);
          if (from !== 'user' && from !== id && !(from === 'lead' && id !== 'lead'))
            throw bad(`@${from} cannot change @${id}; agents update themselves, and the lead updates workers`, 403);
          if (['adapter', 'model', 'cwd', 'effort', 'newSession'].some((key) => input[key] !== undefined)) {
            if (from !== 'user')
              throw bad(
                "Only the user can change an agent's adapter, model, working directory, reasoning effort or session",
                403,
              );
            const current = store.agent(id);
            if (!['stopped', 'error'].includes(current.status) || runner.running(id))
              throw bad(
                'Stop the agent before changing its adapter, model, working directory, reasoning effort or session',
                409,
              );
            if (current.pendingResult)
              throw bad(
                'Deliver the saved result before changing the adapter, model, working directory, reasoning effort or session',
                409,
              );
            if (input.adapter !== undefined) {
              if (!adapters.includes(input.adapter)) throw bad(`Unknown adapter ${input.adapter}`);
              patch.adapter = input.adapter;
              if (input.adapter !== current.adapter) {
                patch.sessionId = null;
                patch.sessionIds = {};
              }
            }
            if (input.cwd !== undefined) {
              if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd))
                throw bad('cwd must be an absolute directory path');
              try {
                if (!(await stat(input.cwd)).isDirectory()) throw new Error('not a directory');
              } catch {
                throw bad('cwd must be an existing directory');
              }
              patch.cwd = resolve(input.cwd);
              if (patch.cwd !== current.cwd) {
                patch.sessionId = null;
                patch.sessionIds = {};
              }
            }
            if (input.newSession !== undefined) {
              if (input.newSession !== true) throw bad('newSession must be true');
              patch.sessionId = null;
              patch.sessionIds = {};
            }
            // null returns the agent to the model that the configuration or the CLI selects. A kept model is not checked
            // against a new adapter: a manual or demo adapter ignores it, and another CLI rejects an unknown one on its first turn.
            const adapter = patch.adapter ?? current.adapter,
              model = input.model === undefined ? (current.model ?? null) : input.model;
            if (model === null && MODEL_REQUIRED_ADAPTERS.includes(adapter))
              throw bad(`The ${adapter} adapter needs a model; pass one such as provider/model-id`);
            if (input.model !== undefined && input.model !== null) {
              const error = modelError(adapter, input.model);
              if (error) throw bad(error);
            }
            if (input.model !== undefined) patch.model = input.model;
            const misplaced = sandboxedWorkspaceError(adapter, patch.cwd ?? current.cwd);
            if (misplaced) throw bad(misplaced);
            // null returns the agent to its CLI's default effort. A kept effort must suit a new adapter too.
            const effort = input.effort === undefined ? (current.effort ?? null) : input.effort;
            if (effort !== null) {
              const error = effortError(patch.adapter ?? current.adapter, effort);
              if (error)
                throw bad(
                  input.effort === undefined ? `${error}; pass an effort for the new adapter, or clear it` : error,
                );
            }
            if (input.effort !== undefined) patch.effort = input.effort;
          }
          if (input.status !== undefined) {
            if (!STATUSES.includes(input.status)) throw bad('Invalid status');
            patch.status = input.status;
            if (store.agent(id).status === 'error' && input.status !== 'error' && !runner.active.has(id))
              patch.lastError = null;
          }
          if (input.task !== undefined) {
            if (typeof input.task !== 'string' || input.task.length > 1800)
              throw bad('Task must be a string of at most 1800 characters');
            patch.task = input.task;
          }
          if (input.status === 'stopped') {
            tasks.guardAgentStop(from, id);
            runner.stop(id);
          }
          if (input.status === 'blocked' && from === id && current.role === 'worker' && current.status !== 'blocked')
            await notifyBlockedWorker(current);
          const agent = store.updateAgent(id, patch);
          runner.kick();
          return send(response, 200, agent);
        }
        if (request.method === 'POST' && action === 'stop') {
          const input = await body(request);
          tasks.guardAgentStop(actor(request, input), id);
          return send(response, 200, runner.stop(id));
        }
        if (request.method === 'POST' && action === 'ack') {
          selfOrUser(request, id);
          const input = await body(request);
          if (!Number.isSafeInteger(input.id) || input.id < 1) throw bad('id must be a positive message integer');
          // An explanation leaves the agent's queue for its next turn, so it acknowledges nothing either.
          if (runner.running(id))
            throw bad('Managed turns acknowledge their own messages; manual ack is unavailable while running', 409);
          if (store.agent(id).pendingResult?.messageIds.includes(input.id))
            throw bad(
              'This message has a saved managed result. Set the agent idle to deliver it before acknowledgement.',
              409,
            );
          store.ack(id, input.id);
          return send(response, 200, { ok: true });
        }
        if (request.method === 'GET' && action === 'inbox') {
          selfOrUser(request, id);
          const wait = Number(parsed.searchParams.get('wait') || 0);
          if (!Number.isFinite(wait) || wait < 0 || wait > 25) throw bad('wait must be between 0 and 25 seconds');
          if (!store.inbox(id).length && wait > 0) {
            await new Promise((resolveWait) => {
              const finish = () => {
                clearTimeout(timer);
                store.off('change', check);
                response.off('close', finish);
                resolveWait();
              };
              const check = () => {
                if (store.inbox(id).length) finish();
              };
              const timer = setTimeout(finish, wait * 1000);
              store.on('change', check);
              response.on('close', finish);
            });
          }
          if (!response.destroyed) return send(response, 200, { messages: store.inbox(id) });
          return;
        }
      }
      if (request.method === 'GET' && !pathname.startsWith('/api/')) {
        const file = pathname === '/' ? 'index.html' : pathname.slice(1);
        if (file.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(file)) throw bad('Not found', 404);
        const full = frameAsset ? join(root, frameAsset.file) : join(root, 'public', file);
        // The frame's files answer only at their listed paths, which carry the frame's policy and no other. Another
        // spelling that reaches the same file, such as a doubled slash or another letter case on a file system that
        // ignores case, would serve the frame page with the dashboard's policy.
        if (!frameAsset && FRAME_DIRECTORIES.includes(relative(join(root, 'public'), full).toLowerCase().split(sep)[0]))
          throw bad('Not found', 404);
        let contents;
        try {
          contents = await readFile(full);
        } catch {
          throw bad('Not found', 404);
        }
        if (frameAsset?.commonJs) contents = commonJsModule(contents.toString('utf8'));
        const mime =
          {
            '.html': 'text/html',
            '.css': 'text/css',
            '.js': 'text/javascript',
            '.mjs': 'text/javascript',
            '.svg': 'image/svg+xml',
          }[extname(file)] || 'application/octet-stream';
        response.writeHead(200, {
          'Content-Type': `${mime}; charset=utf-8`,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': frameAsset?.policy ?? PAGE_POLICY,
          ...(frameAsset ? { 'Access-Control-Allow-Origin': '*' } : {}),
        });
        response.end(contents);
        return;
      }
      throw bad('Not found', 404);
    } catch (error) {
      if (!response.headersSent) send(response, error.status || 500, { error: error.message });
      else response.destroy(error);
    }
  };
  // handle answers every error with a response, so its promise does not reject.
  const server = http.createServer((request, response) => void handle(request, response));
  const app = {
    server,
    store,
    chat,
    runner,
    tasks,
    waiting,
    activities,
    reminders,
    digestWindow,
    contexts,
    visuals,
    pricing,
    transcripts,
    state,
    dashboard,
    identity,
    sockets,
    get signInUrl() {
      return `${url}/?token=${identity.token}`;
    },
    async start() {
      await runner.sweepImages();
      await sweepPausedProcesses({ store });
      await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          try {
            const address = server.address();
            if (!address || typeof address === 'string') throw new Error('Mu did not bind a TCP port');
            boundPort = address.port;
            if (port === 0) {
              url = `http://127.0.0.1:${boundPort}`;
              runner.url = url;
              lock.updatePort(boundPort);
            }
            resolveListen();
          } catch (error) {
            server.close((closeError) => {
              reject(
                closeError ? new AggregateError([error, closeError], 'Could not finish starting the Mu server') : error,
              );
            });
          }
        });
      });
      stopEventLoopMonitor = startSleepNotices({ store, chat, turnRecords: () => runner.turnRecords() });
      await pricing.start();
      // Prices Codex sessions that are still unpriced, including those recorded before Mu priced Codex usage.
      runner.reprice({ fetchMissing: true });
      // Started before the chat, so that reminders that fell due while Mu was down go out as soon as it connects.
      void reminders.start();
      void digestWindow.start();
      try {
        await chat.start();
      } catch (error) {
        if (requireIrc)
          throw Object.assign(
            new Error(
              `IRC unavailable at ${ircHost}:${ircPort}: ${error.message}. Mu exits so that launchd starts it again; start the broker with npm run chat:up.`,
              { cause: error },
            ),
            { expected: true },
          );
        console.error(`IRC unavailable: ${error.message}. Dashboard remains available; start IRC, then restart Mu.`);
        return url;
      }
      // A broker lost after the start is reconnected in this process. Exiting instead would make launchd start whatever
      // main holds then, without the start check.
      let reconnecting = false;
      const reconnect = async () => {
        reconnecting = true;
        console.error(
          `${new Date().toISOString()} ${chat.state.error || 'IRC disconnected'}. Reconnecting every ${reconnectDelayMs / 1000} seconds.`,
        );
        let lastError = null;
        while (!closing && !chat.state.connected) {
          await new Promise((resolveWait) => setTimeout(resolveWait, reconnectDelayMs).unref());
          if (closing) break;
          try {
            await chat.start();
          } catch (error) {
            if (error.message !== lastError)
              console.error(`${new Date().toISOString()} IRC reconnect failed: ${error.message}`);
            lastError = error.message;
          }
        }
        reconnecting = false;
        if (!closing && chat.state.connected) {
          console.log(`${new Date().toISOString()} IRC reconnected`);
          runner.kick();
        }
      };
      chat.on('change', () => {
        if (!chat.state.connected && !closing && !reconnecting) void reconnect();
      });
      runner.kick();
      // The record only words a notice, so an unreadable one is reported and removed instead of stopping the start.
      let record = null;
      try {
        record = await readRestartRecord(dataDir);
      } catch (error) {
        console.error(`${error.message}. It is removed; the restart notice is not posted.`);
        await removeRestartRecord(dataDir);
      }
      if (record) {
        await removeRestartRecord(dataDir);
        const mention = record.requestedBy === 'user' ? '@user' : `@${record.requestedBy}`;
        const text = `${mention} Mu restarted as requested at ${record.requestedAt}. It runs again as process ${process.pid}, started at ${startedAt}; the previous process was ${record.previous.pid}. Confirm it with the service command.`;
        if (record.conversationId && store.conversation(record.conversationId))
          await notify(record.conversationId, text);
        else console.log(text);
      }
      return url;
    },
    close() {
      return (closing ??= (async () => {
        stopEventLoopMonitor?.();
        stopEventLoopMonitor = null;
        const remindersStopped = reminders.stop();
        const digestStopped = digestWindow.stop();
        // The rest of the shutdown still runs, so turns that were terminated are recorded as interrupted.
        let failure = null;
        try {
          runner.close();
        } catch (error) {
          failure = error;
        }
        await evals.close();
        pricing.close();
        dashboard.close();
        await new Promise((resolveClose) => server.close(resolveClose));
        await sockets.close();
        while (runner.active.size || runner.explaining.size)
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        await runner.repricing;
        chat.close();
        await remindersStopped;
        await digestStopped;
        store.close();
        lock.release();
        if (failure) throw failure;
      })());
    },
    shutdown,
  };
  return app;
}

export async function loadConfig(filename, { required = false } = {}) {
  let raw;
  try {
    raw = await readFile(filename, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && !required) return {};
    throw error;
  }
  const config = object(JSON.parse(raw));
  if (config.pricing !== undefined) {
    const pricing = object(config.pricing);
    if (Object.keys(pricing).some((key) => key !== 'enabled'))
      throw new Error(
        `Invalid pricing: unknown keys ${Object.keys(pricing)
          .filter((key) => key !== 'enabled')
          .join(', ')}`,
      );
    if (pricing.enabled !== undefined && typeof pricing.enabled !== 'boolean')
      throw new Error('Invalid pricing.enabled: expected a boolean');
  }
  if (config.digest !== undefined) {
    const { everyMinutes, ...unknown } = object(config.digest);
    if (Object.keys(unknown).length) throw new Error(`Invalid digest: unknown keys ${Object.keys(unknown).join(', ')}`);
    if (everyMinutes !== undefined) checkedEveryMinutes(everyMinutes);
  }
  if (config.adapters !== undefined) {
    object(config.adapters);
    for (const [name, adapter] of Object.entries(config.adapters)) {
      object(adapter);
      if (
        !/^[a-z][a-z0-9-]*$/.test(name) ||
        ['codex', 'claude', 'pi', 'manual', 'demo'].includes(name) ||
        typeof adapter.command !== 'string' ||
        !adapter.command ||
        !Array.isArray(adapter.args) ||
        !adapter.args.every((arg) => typeof arg === 'string')
      )
        throw new Error(`Invalid custom adapter ${name}: expected {command: string, args: string[]}`);
    }
  }
  if (config.cliArgs !== undefined) {
    object(config.cliArgs);
    for (const [name, args] of Object.entries(config.cliArgs)) {
      if (
        !['codex', 'claude', 'pi'].includes(name) ||
        !Array.isArray(args) ||
        !args.every((arg) => typeof arg === 'string')
      )
        throw new Error(`Invalid cliArgs.${name}: expected an array of strings for codex, claude or pi`);
    }
  }
  if (config.roleCliArgs !== undefined) {
    for (const [role, byAdapter] of Object.entries(object(config.roleCliArgs))) {
      if (!['lead', 'worker'].includes(role))
        throw new Error(`Invalid roleCliArgs.${role}: the role must be lead or worker`);
      for (const [name, args] of Object.entries(object(byAdapter))) {
        if (
          !['codex', 'claude', 'pi'].includes(name) ||
          !Array.isArray(args) ||
          !args.every((arg) => typeof arg === 'string')
        )
          throw new Error(`Invalid roleCliArgs.${role}.${name}: expected an array of strings for codex, claude or pi`);
      }
    }
  }
  // Mu merges the lead's memory switch into the last --settings, so a value it cannot merge is refused at the start,
  // not at the lead's first turn.
  claudeLeadArgs([...(config.cliArgs?.claude || []), ...(config.roleCliArgs?.lead?.claude || [])]);
  if (config.piSandbox !== undefined) {
    const { localPorts = [], writableRoots = [], ...unknown } = object(config.piSandbox);
    if (Object.keys(unknown).length)
      throw new Error(`Invalid piSandbox: unknown keys ${Object.keys(unknown).join(', ')}`);
    if (!Array.isArray(localPorts) || !localPorts.every((port) => Number.isInteger(port) && port > 0 && port < 65536))
      throw new Error('Invalid piSandbox.localPorts: expected an array of TCP port numbers');
    if (!Array.isArray(writableRoots) || !writableRoots.every((path) => typeof path === 'string' && isAbsolute(path)))
      throw new Error('Invalid piSandbox.writableRoots: expected an array of absolute paths');
  }
  if (config.codexSandbox !== undefined) {
    const { writableRoots = [], ...unknown } = object(config.codexSandbox);
    if (Object.keys(unknown).length)
      throw new Error(`Invalid codexSandbox: unknown keys ${Object.keys(unknown).join(', ')}`);
    if (!Array.isArray(writableRoots) || !writableRoots.every((path) => typeof path === 'string' && isAbsolute(path)))
      throw new Error('Invalid codexSandbox.writableRoots: expected an array of absolute paths');
  }
  return config;
}

/** @param {{pricing?: {enabled?: boolean}}} config */
export function pricingEnabledFromConfig(config) {
  return config.pricing?.enabled !== false;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let app;
  try {
    const outdated = await dependencyError(ROOT);
    if (outdated) throw Object.assign(new Error(outdated), { expected: true });
    const home = resolveHome(process.env);
    const leftover = await leftoverError({ root: ROOT, env: process.env, home });
    if (leftover) throw Object.assign(new Error(leftover), { expected: true });
    const configFile = resolveConfigFile(process.env, home);
    const config = await loadConfig(configFile, { required: process.env.MU_CONFIG !== undefined });
    const launchd = launchdJob();
    app = await createApp({
      launchd,
      home,
      configFile,
      requireIrc: process.env.MU_REQUIRE_IRC === '1',
      port: Number(process.env.MU_PORT || 4310),
      dataDir: resolveDataDir(process.env, home),
      ircHost: process.env.MU_IRC_HOST || '127.0.0.1',
      ircPort: Number(process.env.MU_IRC_PORT || 6667),
      channel: process.env.MU_IRC_CHANNEL || '#mu',
      custom: config.adapters || {},
      pricingEnabled: pricingEnabledFromConfig(config),
      cliArgs: config.cliArgs || {},
      roleCliArgs: config.roleCliArgs || {},
      piSandbox: config.piSandbox || {},
      codexSandbox: config.codexSandbox || {},
      digestEveryMinutes: config.digest?.everyMinutes ?? DEFAULT_EVERY_MINUTES,
    });
    const url = await app.start();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => app.shutdown(0));
    // Readiness is announced only after a signal can trigger the clean shutdown.
    // A launchd job's output goes to a log file, which must not hold the user credential.
    console.log(
      `Mu dashboard: ${url}\n${launchd ? `Running as launchd job ${launchd.label}. Print the sign-in link with: node src/cli.mjs dashboard` : `Sign in this browser once with: ${app.signInUrl}`}`,
    );
  } catch (error) {
    // launchd repeats an expected failure every ThrottleInterval, so it gets one dated line instead of a stack.
    console.error(error.expected ? `${new Date().toISOString()} ${error.message}` : error);
    if (app) await app.close().catch((closeError) => console.error(closeError));
    process.exit(1);
  }
}
