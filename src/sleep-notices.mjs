import { startEventLoopMonitor } from './event-loop-monitor.mjs';

const MAX_NOTICE_DIAGNOSTIC_CHARS = 4000;

/** @typedef {{durationMs: number, startTime: number, endTime: number, wallStart: number, wallEnd: number}} EventLoopBlock */
/** @typedef {{agentId: string, conversationId: string, messageIds: number[], startedAt: number, outcomeAt?: number, finishedAt?: number, outcome?: 'normal'|'error'|'no-reply', error?: string, shutdown?: boolean, done?: Promise<void>}} TurnRecord */
/** @typedef {{conversation: (id: string) => {members: string[]}|null}} NoticeStore */
/** @typedef {{send: (from: string, text: string, conversationId: string) => Promise<unknown>}} NoticeChat */

const describeMessages = (ids) =>
  ids.length === 1 ? `message #${ids[0]}` : `messages ${ids.map((id) => '#' + id).join(', ')}`;

function durationLabel(durationMs) {
  const seconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (!minutes) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return `${minutes} minute${minutes === 1 ? '' : 's'}${remainingSeconds ? ` ${remainingSeconds} second${remainingSeconds === 1 ? '' : 's'}` : ''}`;
}

function safeDiagnostic(error) {
  const characters = Array.from(error.replaceAll('@', '＠'));
  return characters.length > MAX_NOTICE_DIAGNOSTIC_CHARS
    ? `${characters.slice(0, MAX_NOTICE_DIAGNOSTIC_CHARS).join('')}…`
    : characters.join('');
}

/**
 * @param {{store: NoticeStore, chat: NoticeChat, turnRecords: () => TurnRecord[]}} options
 */
export function createSleepNoticeHandler({ store, chat, turnRecords }) {
  const pending = new WeakSet();
  const notified = new WeakSet();

  function post(entry, block) {
    if (notified.has(entry)) return;
    notified.add(entry);
    const conversation = store.conversation(entry.conversationId);
    const leadInRoom = conversation?.members.includes('lead') ?? false;
    const destination = leadInRoom ? entry.conversationId : 'dm-lead';
    const destinationConversation = store.conversation(destination);
    if (!destinationConversation?.members.includes('lead')) {
      console.error(
        `Could not post the sleep interruption notice for @${entry.agentId}: the lead is not in ${destination}`,
      );
      return;
    }
    const roomNote = leadInRoom
      ? `in ${entry.conversationId}`
      : `in ${entry.conversationId}; the lead is not a member, so this notice is in the lead's direct chat`;
    const result =
      entry.outcome === 'error'
        ? `The turn ended with an error: ${safeDiagnostic(entry.error || 'unknown error')}`
        : 'The turn ended without a final reply.';
    const notice = `@lead Mu detected an event-loop gap of ${durationLabel(block.durationMs)} (${new Date(block.wallStart).toISOString()} to ${new Date(block.wallEnd).toISOString()}) while agent \`${entry.agentId}\` was handling ${describeMessages(entry.messageIds)} ${roomNote}. ${result} Inspect the agent's partial work before resuming it; Mu did not resume it. After addressing the cause, resume it with \`status --id ${entry.agentId} --status idle\`.`;
    void Promise.resolve()
      .then(() => chat.send('system', notice, destination))
      .catch((error) => {
        console.error(
          `Could not post the sleep interruption notice for @${entry.agentId} ${describeMessages(entry.messageIds)} in ${destination}: ${error.message}`,
        );
      });
  }

  /** @param {EventLoopBlock} block */
  return function report(block) {
    for (const entry of new Set(turnRecords())) {
      if (
        entry.shutdown ||
        notified.has(entry) ||
        entry.startedAt > block.startTime ||
        (entry.outcomeAt !== undefined && entry.outcomeAt < block.startTime)
      )
        continue;
      if (entry.outcome === 'normal') continue;
      if (entry.outcome === 'error' || entry.outcome === 'no-reply') {
        post(entry, block);
        continue;
      }
      if (pending.has(entry)) continue;
      pending.add(entry);
      entry.done
        ?.then(() => {
          if (entry.outcome === 'error' || entry.outcome === 'no-reply') post(entry, block);
        })
        .catch((error) => {
          console.error(`Could not check the sleep interruption of @${entry.agentId}: ${error.message}`);
        });
    }
  };
}

/**
 * @param {{store: NoticeStore, chat: NoticeChat, turnRecords: () => TurnRecord[]}} options
 */
export function startSleepNotices(options) {
  return startEventLoopMonitor({ onLongBlock: createSleepNoticeHandler(options) });
}
