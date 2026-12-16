import { httpError as bad } from './http-error.mjs';

// The full context of a message: on the user's request, an agent explains in plain words what a message is about, for a
// user who no longer remembers. See "Full context of a message" in docs/architecture.md.

// Why an agent cannot write a context now, or null when it can. Mu writes one in a turn of the agent's own CLI, so the
// agent must be one whose turns Mu runs, and one that runs turns at all.
export function explainerError(agent, id) {
  if (!agent) return id === 'lead' ? 'there is no lead' : `@${id} is not registered`;
  if (agent.adapter === 'manual') return `@${agent.id} is a manual agent, whose turns Mu does not run`;
  if (agent.status === 'stopped') return `@${agent.id} is stopped`;
  if (agent.status === 'error') return `@${agent.id} has failed and runs no turn until it is resumed`;
  if (agent.paused) return `@${agent.id} is paused`;
  return null;
}

// The agents that could explain a message, best first. The author knows best why it wrote the message, while it still
// runs turns. The user's own message in a private chat went to that chat's agent, which knows what it asked for. The lead
// explains the rest: system notices, the messages of retired workers and of agents that cannot run a turn.
export function explainerCandidates(store, message) {
  const candidates = [];
  if (message.from !== 'user' && message.from !== 'system') candidates.push(message.from);
  else if (message.from === 'user') {
    const conversation = store.conversation(message.conversationId);
    if (conversation?.kind === 'direct') candidates.push(conversation.members.find((id) => id !== 'user'));
  }
  if (!candidates.includes('lead')) candidates.push('lead');
  return candidates;
}

// The agent that explains a message, or the reasons why none can.
export function explainerFor(store, message) {
  const reasons = [];
  for (const id of explainerCandidates(store, message)) {
    const reason = explainerError(store.agent(id), id);
    if (!reason) return { agentId: id, reasons };
    reasons.push(reason);
  }
  return { agentId: null, reasons };
}

/**
 * @param {object} options
 * @param {import('./store.mjs').Store} options.store
 * @param {{ kick: () => void }} options.runner
 */
export function createContexts({ store, runner }) {
  // A written context is final. An open one stays with its agent while that agent can still write it; a failed one,
  // or one whose agent stopped or failed meanwhile, is asked for again, of the agent that can explain the message now.
  const request = (messageId) => {
    const message = store.message(messageId);
    if (!message) throw bad(`Unknown message ${messageId}`, 404);
    if (message.conversationId.startsWith('dm-') && store.agent(message.conversationId.slice(3))?.analysis)
      throw bad('Ask the analysis worker directly about this message', 403);
    const current = store.messageContext(messageId);
    if (current?.status === 'ready') return { status: 200, context: current };
    if (current && ['pending', 'running'].includes(current.status) && !explainerError(store.agent(current.agentId)))
      return { status: 200, context: current };
    const { agentId, reasons } = explainerFor(store, message);
    if (!agentId)
      throw bad(
        `No agent can explain message #${messageId} now: ${reasons.join('; ')}. Resume or continue one, then ask again.`,
        409,
      );
    const context = store.requestContext(messageId, agentId);
    runner.kick();
    return { status: 202, context };
  };

  const handle = async ({ request: httpRequest, response, pathname, body, send, actor }) => {
    const match = pathname.match(/^\/api\/messages\/([1-9]\d{0,15})\/context$/);
    if (!match) return false;
    if (httpRequest.method !== 'POST') throw bad('Ask for a full context with POST', 405);
    const input = await body(httpRequest);
    // The context is written for the user, who asks for it from the dashboard; agents read it with the message.
    if (actor(httpRequest, input) !== 'user') throw bad('Only the user asks for the full context of a message', 403);
    const { status, context } = request(Number(match[1]));
    send(response, status, context);
    return true;
  };

  return {
    request,
    handle,
    // What a dashboard that connects now needs: the contexts being written and the failed ones. A written one reaches it
    // with its message, and one that a connected dashboard holds stays there, as it never changes.
    list: () => store.unwrittenContexts(),
    find: (id) => store.messageContext(Number(id)),
  };
}
