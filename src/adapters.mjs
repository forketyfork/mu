import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { splitChoices } from './choices.mjs';
import { privateUserPaths, sandboxPi } from './sandbox.mjs';
import { SERVICE_NODE } from './service.mjs';

// Adapters whose CLI takes a model per process; other adapters reject a per-agent model.
export const MODEL_ADAPTERS = ['claude', 'codex', 'pi'];
// Adapters that cannot run without an explicit model.
export const MODEL_REQUIRED_ADAPTERS = ['pi'];
// What a per-agent model must look like, and where it is accepted. Null: the model suits the adapter.
export function modelError(adapter, model) {
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/.test(model))
    return 'Model must be 1–100 letters, digits or ._:/@- characters, starting with a letter or digit';
  if (!MODEL_ADAPTERS.includes(adapter))
    return `The ${adapter} adapter does not take a model; models are supported for ${MODEL_ADAPTERS.join(', ')}`;
  return null;
}

// Reasoning effort levels each CLI accepts, verified by one-turn probes. Claude Code and pi only warn about an
// unknown level and run on their default, so Mu rejects it before it reaches them.
export const EFFORT_LEVELS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};

export function effortError(adapter, effort) {
  const levels = EFFORT_LEVELS[adapter];
  if (!levels)
    return `The ${adapter} adapter does not take a reasoning effort; efforts are supported for ${Object.keys(EFFORT_LEVELS).join(', ')}`;
  if (!levels.includes(effort))
    return `The ${adapter} adapter takes a reasoning effort of ${levels.join(', ')}; got ${JSON.stringify(effort)}`;
  return null;
}

export const modelArgs = ({ adapter, model }) => (model ? [adapter === 'codex' ? '-m' : '--model', model] : []);
export const effortArgs = ({ adapter, effort }) =>
  !effort
    ? []
    : adapter === 'codex'
      ? ['-c', `model_reasoning_effort=${effort}`]
      : [adapter === 'pi' ? '--thinking' : '--effort', effort];

// Adapters whose agents run in a sandbox that keeps Mu's data directory unreadable, apart from their own files.
export const SANDBOXED_ADAPTERS = ['codex', 'pi'];

// Adapters whose CLI takes the pictures of a turn's messages with the prompt: Claude Code as image blocks of a
// stream-json user message, Codex as --image files and pi as @file arguments. Other adapters get a line per picture
// that names the command that saves it. See "Images in messages" in docs/architecture.md.
export const IMAGE_ADAPTERS = ['claude', 'codex', 'pi'];

/**
 * The arguments that hand a turn's pictures to its CLI. Codex and pi read files, which the runner writes for the turn.
 * @param {string} adapter
 * @param {{ file?: string }[]} images
 */
function imageArgs(adapter, images) {
  if (!images.length) return [];
  if (adapter === 'claude') return ['--input-format', 'stream-json'];
  const files = images.map(({ file }) => {
    if (!file) throw new Error(`The ${adapter} adapter takes pictures as files, and Mu wrote none for this turn`);
    return file;
  });
  // Codex splits an --image value at commas and drops a file it cannot read without a word, so a path with a comma
  // would leave the agent without the picture.
  if (adapter === 'codex') {
    const comma = files.find((file) => file.includes(','));
    if (comma)
      throw new Error(
        `Codex splits --image paths at commas, so it cannot read ${comma}; move the Mu data directory to a path without a comma`,
      );
    return files.map((file) => `--image=${file}`);
  }
  if (adapter === 'pi') return files.map((file) => `@${file}`);
  throw new Error(`The ${adapter} adapter takes no pictures`);
}

/**
 * Claude Code's input for a turn with pictures: one stream-json user message, the prompt and then each picture.
 * @param {string} prompt
 * @param {{ type: string, data: Buffer }[]} images
 */
export function claudeImageInput(prompt, images) {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        ...images.map(({ type, data }) => ({
          type: 'image',
          source: { type: 'base64', media_type: type, data: data.toString('base64') },
        })),
      ],
    },
  })}\n`;
}

export function muCommand(root) {
  const filename = join(root, 'src/cli.mjs');
  const argument = /^[a-zA-Z0-9_./-]+$/.test(filename) ? filename : `'${filename.replaceAll("'", "'\\''")}'`;
  return `node ${argument}`;
}

// A Codex permission profile equivalent to workspace-write with network access, plus the writable,
// read-only and unreadable paths that codexAccess chooses, except that Mu's data directory and the storage in
// privateUserPaths are unreadable, apart from the agent's own credential file and, among the read-only paths, the
// part of a private path that holds the Codex executable. In Codex the most
// specific path wins; for the same path, a later entry here replaces an earlier one. Paths must be real
// paths, because the sandbox matches those. TOML basic strings accept JSON string escapes.
export function codexPermissions({
  dataDir,
  credentialFile,
  privatePaths = privateUserPaths(),
  writable = [],
  readOnly = [],
  unreadable = [],
}) {
  /** @type {Map<string, string>} */
  const access = new Map();
  for (const path of writable) access.set(path, 'write');
  for (const path of readOnly) access.set(path, 'read');
  for (const path of [...unreadable, dataDir, ...privatePaths]) access.set(path, 'deny');
  access.set(credentialFile, 'read');
  const filesystem = [...access].map(([path, mode]) => `${JSON.stringify(path)}="${mode}"`).join(', ');
  return [
    '-c',
    `default_permissions="${CODEX_PROFILE}"`,
    '-c',
    `permissions.${CODEX_PROFILE}={extends=":workspace", filesystem={${filesystem}}, network={enabled=true}}`,
  ];
}
const CODEX_PROFILE = 'mu-agent';

// A step that the sandbox refuses goes to Codex's reviewer, which can approve running that one command
// with the whole file system writable and the profile's deny entries kept. Mu sets the policy instead of
// inheriting it from the user's configuration, because a non-interactive turn has no user to ask;
// cliArgs.codex comes later and can override it.
export const CODEX_APPROVALS = ['-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"'];
// The user's execpolicy rules are ignored: they are allow rules for interactive use, and an allow rule
// skips the review while a profile with deny entries keeps the command sandboxed, so a matching command
// could never leave the sandbox, even when the agent asked for that.
const CODEX_EXEC_OPTIONS = ['--json', '--skip-git-repo-check', '--ignore-rules'];

// The lead's memory is Mu's: plain files in the Mu home, delivered by the runner. The CLI's own memory is turned off for
// the lead, and for no other role, so that two memories do not run side by side and the lead's does not depend on the
// user's CLI configuration. pi has none. Codex takes the last -c for a key, so the switch goes after cliArgs.codex.
const CODEX_MEMORY_OFF = ['-c', 'features.memories=false'];

// Claude Code takes only the last --settings flag (probed with 2.1.323: with two flags, the earlier one is ignored), so
// the switch goes into the last flag's JSON object, which holds the configured settings. A value that is not a JSON
// object, such as a file name, cannot be merged, so it is refused.
export function claudeLeadArgs(args) {
  const index = args.findLastIndex((arg) => arg === '--settings' || arg.startsWith('--settings='));
  if (index === -1) return [...args, '--settings', JSON.stringify({ autoMemoryEnabled: false })];
  const inline = args[index].startsWith('--settings=');
  const value = inline ? args[index].slice('--settings='.length) : args[index + 1];
  let settings;
  try {
    settings = JSON.parse(value);
  } catch {
    settings = undefined;
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings))
    throw new Error(
      `The lead's claude arguments pass --settings ${JSON.stringify(value)}, which is not a JSON object; Mu adds autoMemoryEnabled=false to that object, because Claude Code reads only the last --settings, so give the settings inline as a JSON object`,
    );
  const merged = JSON.stringify({ ...settings, autoMemoryEnabled: false });
  const copy = [...args];
  if (inline) copy[index] = `--settings=${merged}`;
  else copy[index + 1] = merged;
  return copy;
}

// options.pi: {dataDir, home, localPorts, writableRoots, socket, credentialFile, platform, privatePaths} for the pi sandbox.
// options.codex: {dataDir, credentialFile, privatePaths, writable, readOnly, unreadable} for the Codex permission profile.
// options.images: the pictures of the turn, for an adapter in IMAGE_ADAPTERS; Codex and pi need each one's file.
/** @returns {{command: string, args: string[], format: string, env?: Record<string, string>, input?: string}} */
export function commandFor(agent, root, custom = {}, cliArgs = {}, options = {}) {
  /** @type {{ file?: string }[]} */
  const images = options.images ?? [];
  if (images.length && !IMAGE_ADAPTERS.includes(agent.adapter))
    throw new Error(`The ${agent.adapter} adapter takes no pictures`);
  if (agent.adapter === 'codex') {
    if (!options.codex?.dataDir || !options.codex.credentialFile)
      throw new Error('A Codex agent needs the Mu data directory and its credential file for its permission profile');
    const globalArgs = [
      ...codexPermissions(options.codex),
      ...(agent.analysis ? [] : CODEX_APPROVALS),
      ...(cliArgs.codex || []),
      ...(agent.analysis ? ['-c', 'approval_policy="never"'] : []),
      ...(agent.role === 'lead' || agent.analysis ? CODEX_MEMORY_OFF : []),
      ...effortArgs(agent),
    ];
    const model = modelArgs(agent);
    return agent.sessionId
      ? {
          command: 'codex',
          args: [
            ...globalArgs,
            'exec',
            'resume',
            ...model,
            ...CODEX_EXEC_OPTIONS,
            ...imageArgs('codex', images),
            agent.sessionId,
            '-',
          ],
          format: 'codex',
        }
      : {
          command: 'codex',
          args: [...globalArgs, 'exec', ...model, ...CODEX_EXEC_OPTIONS, ...imageArgs('codex', images), '-'],
          format: 'codex',
        };
  }
  // The agent's own model and effort come after cliArgs, so they override those set there for the whole adapter;
  // each CLI takes the last occurrence of a repeated option.
  if (agent.adapter === 'claude')
    return {
      command: 'claude',
      args: [
        ...(agent.role === 'lead' ? claudeLeadArgs(cliArgs.claude || []) : cliArgs.claude || []),
        ...modelArgs(agent),
        ...effortArgs(agent),
        '-p',
        '--verbose',
        '--output-format',
        'stream-json',
        '--permission-prompts',
        'none',
        '--allowedTools',
        `Bash(${muCommand(root)} *)`,
        ...(agent.sessionId ? ['--resume', agent.sessionId] : []),
        ...imageArgs('claude', images),
      ],
      format: 'claude',
    };
  // pi lets the caller name the session, so a new session gets its ID from Mu and later turns reuse it.
  // pi has no approval prompts or sandbox of its own, so Mu runs the whole process inside Seatbelt.
  if (agent.adapter === 'pi')
    return {
      ...sandboxPi({
        ...options.pi,
        root,
        agent,
        args: [
          ...(cliArgs.pi || []),
          '-p',
          '--mode',
          'json',
          ...modelArgs(agent),
          ...effortArgs(agent),
          '--session-id',
          agent.sessionId || randomUUID(),
          ...imageArgs('pi', images),
        ],
      }),
      format: 'pi',
    };
  if (agent.adapter === 'demo')
    return { command: SERVICE_NODE, args: [join(root, 'scripts/demo-agent.mjs')], format: 'text' };
  const config = custom[agent.adapter];
  if (!config) throw new Error(`No executable adapter configured for ${agent.adapter}`);
  return {
    command: config.command,
    args: config.args.map((value) => value.replaceAll('{session}', agent.sessionId || '')),
    format: 'text',
  };
}

function parseEvents(format, stdout) {
  return stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`Invalid ${format} JSON event: ${line.slice(0, 120)}`);
      }
    });
}

export function emptyUsage() {
  return { sessionId: null, model: null, contextTokens: null, contextWindow: null, costUsd: null, totalTokens: null };
}

// Reports only what each CLI's machine-readable output states; see the runtime usage section in docs/architecture.md.
export function foldUsage(format, usage, event) {
  if (format === 'claude' && event.session_id) usage = { ...usage, sessionId: event.session_id };
  if (format === 'codex' && event.type === 'thread.started') usage = { ...usage, sessionId: event.thread_id };
  if (format === 'claude') {
    if (event.type === 'system' && event.subtype === 'init' && event.model) return { ...usage, model: event.model };
    // Subagent messages carry a parent tool use and occupy their own context.
    if (event.type === 'assistant' && !event.parent_tool_use_id && event.message?.usage) {
      const tokens = event.message.usage;
      const contextTokens =
        (tokens.input_tokens || 0) +
        (tokens.cache_creation_input_tokens || 0) +
        (tokens.cache_read_input_tokens || 0) +
        (tokens.output_tokens || 0);
      return { ...usage, model: event.message.model || usage.model, contextTokens };
    }
    if (event.type === 'result') {
      const contextWindow = usage.model
        ? (event.modelUsage?.[usage.model]?.contextWindow ?? usage.contextWindow)
        : usage.contextWindow;
      return {
        ...usage,
        contextWindow,
        costUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : usage.costUsd,
      };
    }
  }
  if (format === 'pi') {
    if (event.type === 'session' && event.id) return { ...usage, sessionId: event.id };
    // pi prices each model call from its own model catalog; the turn's spend is their sum.
    if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message.usage) {
      const tokens = event.message.usage;
      return {
        ...usage,
        model: event.message.model || usage.model,
        contextTokens: (tokens.input || 0) + (tokens.cacheRead || 0) + (tokens.cacheWrite || 0) + (tokens.output || 0),
        costUsd: typeof tokens.cost?.total === 'number' ? (usage.costUsd || 0) + tokens.cost.total : usage.costUsd,
        totalTokens: (usage.totalTokens || 0) + (tokens.totalTokens || 0),
      };
    }
  }
  // Codex reports cumulative thread usage, not the size of the current context.
  if (format === 'codex' && event.type === 'turn.completed' && event.usage)
    return { ...usage, totalTokens: (event.usage.input_tokens || 0) + (event.usage.output_tokens || 0) };
  return usage;
}

export const NO_REPLY = 'NO_REPLY';

// The status sits next to the proxy's phrase in what each CLI prints: "API Error: 502 local proxy: ...", "unexpected
// status 502 Bad Gateway: local proxy: ..." and "502 local proxy: ...".
const LOCAL_GATEWAY_5XX = /\b5\d\d(?: [A-Za-z ]+:)? local proxy: upstream request failed/;

function localGateway5xx(messages) {
  return LOCAL_GATEWAY_5XX.test(messages.filter((message) => typeof message === 'string').join('\n'));
}

// These fields are the adapter's own failure events. The runner also requires that the process exited by itself before retrying.
export function isLocalGateway5xx(format, event) {
  if (format === 'claude')
    return (
      event.type === 'result' &&
      event.is_error === true &&
      localGateway5xx([event.result, ...(Array.isArray(event.errors) ? event.errors : [])])
    );
  if (format === 'codex')
    return (
      event.type === 'turn.failed' &&
      event.error &&
      localGateway5xx([event.error.message, JSON.stringify(event.error.codex_error_info ?? '')])
    );
  if (format === 'pi')
    return (
      event.type === 'message_end' &&
      event.message?.role === 'assistant' &&
      event.message.stopReason === 'error' &&
      localGateway5xx([event.message.errorMessage])
    );
  return false;
}

// Claude Code reports an API failure as a synthetic assistant message, followed by an error result; the model produced nothing.
function isSyntheticApiError(event) {
  return event.type === 'assistant' && event.message?.model === '<synthetic>' && typeof event.error === 'string';
}

function hasClaudeOutput(event) {
  if (isSyntheticApiError(event)) return false;
  if (event.type === 'assistant' && event.message?.role === 'assistant') return true;
  if (event.type === 'user' && Array.isArray(event.message?.content))
    return event.message.content.some((part) => part.type === 'tool_result');
  if (event.type === 'content_block_start' || event.type === 'content_block_delta') return true;
  if (event.type === 'stream_event' && ['content_block_start', 'content_block_delta'].includes(event.event?.type))
    return true;
  return (
    event.type === 'result' &&
    event.is_error !== true &&
    typeof event.result === 'string' &&
    Boolean(event.result.trim())
  );
}

function hasCodexOutput(event) {
  if (!['item.started', 'item.updated', 'item.completed'].includes(event.type)) return false;
  const type = String(event.item?.type || '')
    .toLowerCase()
    .replaceAll('_', '');
  // An error item is a warning the CLI prints, such as missing model metadata; it is neither output nor a tool call.
  return Boolean(type && !['usermessage', 'contextcompaction', 'error'].includes(type));
}

function hasPiOutput(event) {
  if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') return true;
  if (event.type === 'message_update') {
    const update = event.assistantMessageEvent;
    return Boolean(update && update.type !== 'error');
  }
  if (!['message', 'message_start', 'message_end'].includes(event.type)) return false;
  const message = event.message;
  if (message?.role === 'toolResult') return true;
  return message?.role === 'assistant' && Array.isArray(message.content) && message.content.length > 0;
}

// Conservative evidence from machine-readable stream events: once a tool call or any assistant output appears,
// rerunning the prompt could repeat an effect, so the turn is no longer eligible for an automatic retry.
export function hasTurnOutput(format, event) {
  if (format === 'claude') return hasClaudeOutput(event);
  if (format === 'codex') return hasCodexOutput(event);
  if (format === 'pi') return hasPiOutput(event);
  return false;
}

// A final line that is exactly NO_REPLY after other text adds nothing to that text, so it is not posted with it.
export function withoutNoReply(text) {
  const trimmed = text.trim();
  if (trimmed === NO_REPLY) return '';
  return trimmed.replace(/\n[ \t]*NO_REPLY$/, '').trimEnd();
}

function joinReplies(earlier, latest) {
  const parts = [earlier, latest].map(withoutNoReply).filter(Boolean);
  if (parts.length) return parts.join('\n\n');
  return [earlier, latest].some((reply) => reply.trim() === NO_REPLY) ? NO_REPLY : '';
}

// What Mu keeps from a JSON event stream: the session, the final reply or failure, and the usage.
// The runner folds each event as it arrives, so the size of a turn's whole output does not matter.
export function emptyTurn() {
  return { sessionId: null, text: '', failure: null, usage: emptyUsage() };
}

export function foldTurn(format, turn, event) {
  let { sessionId, text, failure } = turn;
  if (format === 'pi') {
    if (event.type === 'session') sessionId = event.id;
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const message = event.message;
      failure = ['error', 'aborted'].includes(message.stopReason)
        ? message.errorMessage || `pi turn ended with ${message.stopReason}`
        : null;
      text = (message.content || [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('');
    }
  } else if (format === 'codex') {
    if (event.type === 'thread.started') sessionId = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text;
    if (event.type === 'turn.failed') {
      const info = event.error?.codex_error_info;
      failure = `${event.error?.message || 'Codex turn failed'}${info ? ` (codex_error_info: ${typeof info === 'string' ? info : JSON.stringify(info)})` : ''}`;
    }
  } else {
    if (event.session_id) sessionId = event.session_id;
    // One process can run several responses: a background task that finishes after the reply starts another, and
    // its result, often NO_REPLY, would otherwise replace the reply. Each response's result is part of the turn's reply.
    if (event.type === 'result') {
      text = joinReplies(text, event.result || '');
      if (event.is_error) failure = event.errors?.join('; ') || event.result || 'Claude turn failed';
    }
  }
  return { sessionId, text, failure, usage: foldUsage(format, turn.usage, event) };
}

// A text adapter's turn is its whole stdout; a JSON adapter's turn is the fold of its events.
export function readTurn(format, stdout) {
  if (format === 'text') return { stdout };
  return parseEvents(format, stdout).reduce((turn, event) => foldTurn(format, turn, event), emptyTurn());
}

// The reply of a turn: its text, or NO_REPLY, and the choices that a last line `Choices: A | B` offers.
function finalReply(text, sessionId) {
  const body = withoutNoReply(text);
  return { ...(body ? splitChoices(body) : { text: NO_REPLY }), sessionId };
}

export function turnReply(format, turn) {
  if (format === 'text') {
    if (!turn.stdout.trim()) throw new Error('Custom adapter produced no final response; return text or NO_REPLY');
    return finalReply(turn.stdout, null);
  }
  if (turn.failure) throw new Error(turn.failure);
  if (!turn.text.trim()) throw new Error(`${format} produced no final response`);
  return finalReply(turn.text, turn.sessionId);
}

export function parseUsage(format, stdout) {
  return readTurn(format, stdout).usage ?? null;
}

export function parseOutput(format, stdout) {
  return turnReply(format, readTurn(format, stdout));
}
