import { randomUUID } from 'node:crypto';
import { httpError as bad } from './http-error.mjs';

const MAX_TEXT = 200;
// Cards are read as plain sentences. A reference the user cannot resolve at a glance defeats the list.
const REFERENCE = /#\d+|https?:\/\//i;

// `notify` posts a system line in the lead's direct chat; the user's dismissal of a card is told there.
export function createWaiting({ store, tasks, notify }) {
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS waiting (id TEXT PRIMARY KEY, text TEXT NOT NULL, createdAt TEXT NOT NULL)',
  );
  // A card without a task has a null taskId and shows no task icon.
  if (
    !store.db
      .prepare('PRAGMA table_info(waiting)')
      .all()
      .some((column) => column.name === 'taskId')
  )
    store.db.exec('ALTER TABLE waiting ADD COLUMN taskId TEXT');
  const list = () => store.db.prepare('SELECT id, text, taskId, createdAt FROM waiting ORDER BY rowid').all();
  const lead = (from) => {
    if (store.agent(from)?.role !== 'lead')
      throw bad('Only the team lead changes the waiting list; the user reads, clicks and dismisses its cards', 403);
  };
  const plain = (value) => {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT)
      throw bad(`text must be 1–${MAX_TEXT} characters of plain words`);
    const text = value.trim();
    if (/[\r\n]/.test(text)) throw bad('text must be a single line');
    if (REFERENCE.test(text)) throw bad('Card text uses words only: no PR numbers or links');
    const lowered = text.toLowerCase();
    for (const task of tasks.list()) {
      if (lowered.includes(task.id)) throw bad(`Card text uses words only: it contains the task ID ${task.id}`);
    }
    return text;
  };
  const add = (input, from) => {
    lead(from);
    const text = plain(input.text);
    // A link is optional because some decisions concern no single task. A given ID must name a task that can still be blocked.
    let taskId = null;
    if (input.taskId !== undefined && input.taskId !== null) {
      if (typeof input.taskId !== 'string' || !input.taskId) throw bad('taskId must be a task ID');
      const task = tasks.get(input.taskId);
      if (task.status === 'verified') throw bad(`Task ${task.id} is verified, so nothing it needs is blocked`, 409);
      taskId = task.id;
    }
    const card = { id: `wait-${randomUUID().slice(0, 8)}`, text, taskId, createdAt: new Date().toISOString() };
    store.db
      .prepare('INSERT INTO waiting (id,text,taskId,createdAt) VALUES (?,?,?,?)')
      .run(card.id, card.text, card.taskId, card.createdAt);
    store.changed(['waiting', card.id]);
    return card;
  };
  const remove = (id, from) => {
    lead(from);
    if (!store.db.prepare('DELETE FROM waiting WHERE id=?').run(id).changes)
      throw bad(`Unknown waiting card ${id}`, 404);
    store.changed(['waiting', id]);
    return { ok: true };
  };
  // Cards being dismissed, so that a second click while the notice is on its way tells the lead once.
  const dismissing = new Set();
  // The user may remove any card. The lead is told before the card goes: when the notice fails, the card stays
  // and the user sees the error, instead of the lead never learning that the decision no longer waits.
  // The notice has a transport ID of its own per card, so a click that repeats after a restart, with the notice stored
  // and the card still listed, posts nothing again and only removes the card.
  const dismiss = async (id) => {
    const card = list().find((item) => item.id === id);
    if (!card || dismissing.has(id)) throw bad(`Unknown waiting card ${id}`, 404);
    dismissing.add(id);
    try {
      const linked = card.taskId && tasks.list().some((task) => task.id === card.taskId);
      const transportId = `waiting-dismissed:${id}`;
      if (!store.db.prepare('SELECT 1 FROM messages WHERE transport_id=?').get(transportId))
        await notify(
          `@lead The user dismissed a "Waiting for you" card, so this no longer waits for them: ${card.text}${linked ? ` (task \`${card.taskId}\`)` : ''}`,
          transportId,
        );
      // The lead may have removed the card while the notice was on its way; it is gone, as the user wanted.
      if (store.db.prepare('DELETE FROM waiting WHERE id=?').run(id).changes) store.changed(['waiting', id]);
      return { ok: true };
    } finally {
      dismissing.delete(id);
    }
  };
  const handle = async ({ request, response, pathname, body, send, actor }) => {
    const match = pathname.match(/^\/api\/waiting(?:\/(wait-[a-f0-9]{8}))?$/);
    if (!match) return false;
    const [, id] = match;
    if (request.method === 'GET' && !id) {
      send(response, 200, list());
      return true;
    }
    if (request.method === 'POST' && !id) {
      const input = await body(request);
      send(response, 201, add(input, actor(request, input)));
      return true;
    }
    if (request.method === 'DELETE' && id) {
      const input = await body(request);
      const from = actor(request, input);
      send(response, 200, from === 'user' ? await dismiss(id) : remove(id, from));
      return true;
    }
    throw bad('Unsupported waiting-list operation', 405);
  };
  return { list, add, remove, dismiss, handle };
}
