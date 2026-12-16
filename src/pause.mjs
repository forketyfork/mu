import { execFile } from 'node:child_process';
import { httpError as bad } from './http-error.mjs';

/** @typedef {{ pid: number, pgid: number, started: string }} ProcessIdentity */
/** @typedef {{ at: string, by: string, process?: ProcessIdentity }} PauseRecord */

const KILL_WAIT_MS = 2000;

/**
 * The process group and start time of a process, which tell it apart from a later process that got the same ID; null
 * when no process has the ID.
 * @param {number} pid
 * @returns {Promise<ProcessIdentity|null>}
 */
export function readProcessIdentity(pid) {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-o', 'pgid=,lstart=', '-p', String(pid)],
      // The start time must read the same in the next service, which may run in another time zone.
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
      (error, stdout) => {
        const line = stdout.trim();
        // ps exits 1 and prints nothing when no process has the ID.
        if (error && !line && /** @type {any} */ (error).code === 1) return resolve(null);
        if (error) return reject(error);
        const match = line.match(/^(\d+)\s+(.+)$/);
        if (!match) return reject(new Error(`Unexpected ps output for process ${pid}: ${line}`));
        resolve({ pid, pgid: Number(match[1]), started: match[2].replace(/\s+/g, ' ') });
      },
    );
  });
}

const sameProcess = (a, b) => Boolean(a && b && a.pgid === b.pgid && a.started === b.started);

function signalGroup(kill, pgid, signal) {
  try {
    kill(-pgid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/**
 * A turn that was paused when the service died stays stopped for good: its group was made by setsid, so the kernel
 * neither continues nor hangs it up when its parent goes, and launchd adopts it. The agent's record keeps the paused
 * process, and the next start ends it the way a shutdown ends a turn, after it checks that the process is still the
 * one that was recorded. The message it was handling is left to the store's start, which reports the turn as cut off.
 * @param {{ store: import('./store.mjs').Store, identify?: typeof readProcessIdentity, kill?: (pid: number, signal: string) => void, waitMs?: number, log?: (line: string) => void }} options
 */
export async function sweepPausedProcesses({
  store,
  identify = readProcessIdentity,
  kill = (pid, signal) => process.kill(pid, signal),
  waitMs = KILL_WAIT_MS,
  log = (line) => console.error(line),
}) {
  for (const agent of store.agents()) {
    /** @type {PauseRecord|undefined} */
    const paused = agent.paused;
    if (!paused?.process) continue;
    const recorded = paused.process;
    if (sameProcess(await identify(recorded.pid), recorded)) {
      signalGroup(kill, recorded.pgid, 'SIGTERM');
      signalGroup(kill, recorded.pgid, 'SIGCONT');
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline && sameProcess(await identify(recorded.pid), recorded))
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      const killed = sameProcess(await identify(recorded.pid), recorded);
      if (killed) signalGroup(kill, recorded.pgid, 'SIGKILL');
      log(
        `Ended the turn of @${agent.id} (process ${recorded.pid}) that was paused when Mu last stopped${killed ? '; it ignored SIGTERM, so it got SIGKILL' : ''}`,
      );
    }
    const { process: _process, ...rest } = paused;
    store.updateAgent(agent.id, { paused: rest });
  }
}

/**
 * Pause and Continue for the user and the lead: POST /api/pause and POST /api/continue, each with `agents` (IDs) or
 * `all: true`. The lead pauses and continues workers only, never itself: a pause of its own process group would freeze
 * the turn that asked for it.
 * @param {{ store: import('./store.mjs').Store, runner: import('./runner.mjs').Runner }} options
 */
export function createPause({ store, runner }) {
  const controls = (caller, agent) =>
    caller === 'user' || (agent.role !== 'lead' && !agent.analysis && agent.id !== caller);
  const pausable = (agent) => agent.adapter !== 'manual' && agent.status !== 'stopped';
  const targets = (input, caller, eligible) => {
    if (caller !== 'user' && store.agent(caller)?.role !== 'lead')
      throw bad('Only the user and the lead pause and continue agents', 403);
    const all = input.all === true;
    if (all === (input.agents !== undefined)) throw bad('Name the agents, or pass all: true');
    if (all) return store.agents().filter((agent) => controls(caller, agent) && eligible(agent));
    if (
      !Array.isArray(input.agents) ||
      !input.agents.length ||
      input.agents.length > 100 ||
      !input.agents.every((id) => typeof id === 'string')
    )
      throw bad('agents must be an array of 1–100 agent IDs');
    return [...new Set(input.agents)].map((id) => {
      const agent = store.agent(id);
      if (!agent) throw bad(`Unknown agent @${id}`, 404);
      if (id === caller) throw bad('The lead never pauses or continues itself: its own turn would freeze', 403);
      if (!controls(caller, agent))
        throw bad(
          agent.analysis
            ? 'Only the user controls a PR analysis worker'
            : `@${caller} cannot pause or continue @${id}; the lead controls workers`,
          403,
        );
      return agent;
    });
  };
  const pause = (input, caller) => {
    const agents = targets(input, caller, pausable);
    for (const agent of agents)
      if (!pausable(agent))
        throw bad(
          agent.status === 'stopped'
            ? `@${agent.id} is stopped, so it runs no turn to pause`
            : `@${agent.id} is a manual agent, so Mu runs no turn of it to pause`,
          409,
        );
    const at = new Date().toISOString();
    for (const agent of agents) {
      if (!agent.paused) store.updateAgent(agent.id, { paused: { at, by: caller } });
      runner.pauseTurn(agent.id);
    }
    return { paused: agents.map((agent) => agent.id) };
  };
  // The lead cannot lift a pause that the user set: the user paused the agent to look at it or to stop its work.
  const liftable = (caller, agent) => caller === 'user' || agent.paused?.by !== 'user';
  const resume = (input, caller) => {
    const agents = targets(input, caller, (agent) => Boolean(agent.paused) && liftable(caller, agent)).filter(
      (agent) => agent.paused,
    );
    for (const agent of agents)
      if (!liftable(caller, agent)) throw bad(`The user paused @${agent.id}; only the user continues it`, 403);
    for (const agent of agents) {
      store.updateAgent(agent.id, { paused: null });
      runner.continueTurn(agent.id);
    }
    runner.kick();
    return { continued: agents.map((agent) => agent.id) };
  };
  return {
    pause,
    resume,
    async handle({ request, response, pathname, body, send, actor }) {
      if (request.method !== 'POST' || !['/api/pause', '/api/continue'].includes(pathname)) return false;
      const input = await body(request);
      const caller = actor(request, input);
      send(response, 200, pathname === '/api/pause' ? pause(input, caller) : resume(input, caller));
      return true;
    },
  };
}
