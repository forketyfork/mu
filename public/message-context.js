// The full context of a chat message: a button in the bottom right corner of each message asks an agent to explain the
// message in plain words, and a popover over the button shows the explanation once it is written. A written context is
// kept with the message and shown again without asking anyone. See "Full context of a message" in docs/architecture.md.
import { contextOf, contextPhase } from './model.js';

/**
 * @param {object} options
 * @param {Document} options.document
 * @param {Window} options.window
 * @param {HTMLElement} options.popover The page's one context popover, a manual popover.
 * @param {(path: string, options?: RequestInit) => Promise<any>} options.request Calls the API with the user's credential.
 * @param {() => any} options.state The workspace as the dashboard holds it.
 * @param {(className: string, text: string) => HTMLElement} options.markdown Renders agent text with references.
 * @param {(id: string) => HTMLElement} options.agent The reference of an agent, which opens its private chat.
 * @param {{ play: Function, reveal: Function, stop: Function }} options.motion The page's motion, which honors a wish for less.
 */
export function createMessageContexts({ document, window, popover, request, state, markdown, agent, motion }) {
  const title = /** @type {HTMLElement} */ (popover.querySelector('[data-context-title]'));
  const body = /** @type {HTMLElement} */ (popover.querySelector('[data-context-body]'));
  const close = /** @type {HTMLButtonElement} */ (popover.querySelector('[data-context-close]'));
  // What this page asked for, by message, until the stream reports the request: the answer of a request comes before
  // the stream's record of it. An error of the request itself, which the stream never reports, stays here. Each holds
  // `after`, the time of the request that the stream reported before this one (see contextOf).
  /** @type {Map<number, any>} */
  const asked = new Map();
  /** @type {{ id: number, button: HTMLButtonElement } | null} */
  let open = null;
  let shown = '';
  let shownId = null;

  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const messageOf = (id) => state()?.messages.find((message) => message.id === id) ?? { id };
  // `message` saves the lookup for a caller that holds it already: refresh() syncs every button of the chat.
  const current = (id, message = messageOf(id)) => contextOf(state()?.contexts ?? [], message, asked.get(id));
  const agentOf = (id) => state()?.agents.find((item) => item.id === id) ?? null;
  const labels = {
    none: 'Full context',
    asking: 'Asking for the full context',
    waiting: 'Full context: waiting for its agent',
    queued: 'Full context: asked for',
    writing: 'Full context: being written',
    ready: 'Full context',
    failed: 'Full context: not written',
  };

  const sync = (button, message = undefined) => {
    const id = Number(button.dataset.contextFor);
    const context = current(id, message);
    const phase = contextPhase(context, agentOf(context?.agentId));
    button.dataset.context = phase;
    const label = `${labels[phase] ?? labels.none} of message #${id}`;
    button.setAttribute('aria-label', label);
    button.title = phase === 'ready' ? 'Full context' : labels[phase];
  };

  // A sentence with an agent's reference in it, such as "@lead explains it when its current turn ends."
  const about = (agentId, after) => {
    const line = node('p', 'context-note');
    line.append(agent(agentId), document.createTextNode(` ${after}`));
    return line;
  };

  const content = (id) => {
    const context = current(id);
    const phase = contextPhase(context, agentOf(context?.agentId));
    if (phase === 'ready') {
      const text = markdown('context-text', context.text);
      const by = node('p', 'context-by');
      by.append(document.createTextNode('Explained by '), agent(context.agentId));
      return [text, by];
    }
    if (phase === 'failed') {
      const again = node('button', 'text-button context-again', 'Ask again');
      again.type = 'button';
      again.addEventListener('click', () => void ask(id));
      return [node('p', 'context-error', context.error || 'The full context could not be written.'), again];
    }
    if (phase === 'writing') {
      const note = about(context.agentId, 'is writing the full context of this message…');
      note.classList.add('context-writing');
      return [note];
    }
    if (phase === 'waiting') return [about(context.agentId, 'explains this message when its current turn ends.')];
    if (phase === 'queued') return [about(context.agentId, 'explains this message in a moment.')];
    return [node('p', 'context-note', 'Asking for the full context…')];
  };

  // Above the button, its right edges aligned, or below it where the chat has no room above; always inside the window.
  // It never covers the button, which would then not close it: where neither side has room for all of it, it takes the
  // side with more room, only as high as that room, and scrolls.
  const place = () => {
    if (!open) return;
    const margin = 12;
    const gap = 8;
    const anchor = open.button.getBoundingClientRect();
    popover.style.maxHeight = '';
    const natural = popover.offsetHeight;
    const room = { above: anchor.top - gap - margin, below: window.innerHeight - anchor.bottom - gap - margin };
    const side = natural <= room.above || room.above >= room.below ? 'above' : 'below';
    if (natural > room[side]) popover.style.maxHeight = `${Math.max(0, room[side])}px`;
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    const left = Math.max(margin, Math.min(anchor.right - width, window.innerWidth - width - margin));
    popover.style.left = `${left}px`;
    popover.style.top = `${side === 'above' ? anchor.top - gap - height : anchor.bottom + gap}px`;
    popover.dataset.side = side;
  };

  // The popover's content is drawn again only when what it shows changed, so a state update does not move the reader's
  // selection. A control that had the focus goes with the old content, such as Ask again pressed from the keyboard, so
  // the focus moves to the close button and stays in the popover. It is placed every time: a rebuilt chat moves its button.
  // New content in a popover that stays open, such as the text that replaces the note of the writing agent, opens the
  // popover from its old box to the new one and fades in.
  const draw = () => {
    if (!open) return;
    const context = current(open.id);
    const signature = JSON.stringify([open.id, context, contextPhase(context, agentOf(context?.agentId))]);
    let before = null;
    if (signature !== shown) {
      if (shownId === open.id) before = popover.getBoundingClientRect();
      shown = signature;
      shownId = open.id;
      const focused = body.contains(document.activeElement);
      title.textContent = `Full context of #${open.id}`;
      body.replaceChildren(...content(open.id));
      if (focused) close.focus();
    }
    place();
    if (before) {
      motion.reveal(popover, before, popover.getBoundingClientRect());
      motion.play(body, 'panel');
    }
  };

  const hide = ({ restoreFocus = false } = {}) => {
    if (!open) return;
    const { button } = open;
    open = null;
    shown = '';
    shownId = null;
    motion.stop(popover);
    motion.stop(body);
    popover.hidePopover();
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus && button.isConnected) button.focus();
  };

  // A written context is shown as it is; any other state asks Mu, which keeps a request that is under way.
  async function ask(id) {
    if (current(id)?.status === 'ready') return draw();
    const after = (state()?.contexts ?? []).find((context) => context.messageId === id)?.requestedAt ?? null;
    const own = { messageId: id, status: 'asking', after };
    asked.set(id, own);
    refresh();
    // A snapshot or a newer request replaces this one, and its answer then comes too late, unless it is a written
    // context, which is final whichever request brings it.
    const answered = (record) => {
      if (asked.get(id) === own || record.status === 'ready') asked.set(id, record);
    };
    try {
      answered({ ...(await request(`/api/messages/${id}/context`, { method: 'POST', body: '{}' })), after });
    } catch (error) {
      const old = error.message === 'Not found';
      answered({
        messageId: id,
        status: 'failed',
        after,
        error: old
          ? 'The running Mu service does not explain messages yet. It explains them after its next restart.'
          : error.message,
      });
    }
    refresh();
  }

  const show = (id, button, { focus = false } = {}) => {
    if (open && open.button !== button) open.button.setAttribute('aria-expanded', 'false');
    open = { id, button };
    shown = '';
    shownId = null;
    motion.stop(popover);
    motion.stop(body);
    button.setAttribute('aria-expanded', 'true');
    popover.showPopover();
    draw();
    if (focus) close.focus();
    // A failed context shows why, with its own button to ask again.
    if (!current(id)) void ask(id);
  };

  close.addEventListener('click', () => hide({ restoreFocus: true }));
  // A reference in the explanation opens its agent, task or message elsewhere, away from the button.
  body.addEventListener('click', (event) => {
    if (/** @type {Element} */ (event.target).closest('a, .agent-ref')) hide();
  });
  // A manual popover, so that its own button toggles it; the page closes it on a press elsewhere and on Escape.
  document.addEventListener(
    'pointerdown',
    (event) => {
      const target = /** @type {Element} */ (event.target);
      if (open && !popover.contains(target) && !target.closest?.('.message-context')) hide();
    },
    true,
  );
  document.addEventListener('keydown', (event) => {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      hide({ restoreFocus: popover.contains(document.activeElement) || document.activeElement === open.button });
    }
  });
  // The chat scrolls under a fixed popover, so it follows its button, and closes once the button leaves the chat.
  const follow = () => {
    if (!open) return;
    const log = open.button.closest('.messages');
    const anchor = open.button.getBoundingClientRect();
    const bounds = log?.getBoundingClientRect();
    if (bounds && (anchor.bottom < bounds.top || anchor.top > bounds.bottom)) hide();
    else place();
  };
  document.addEventListener('scroll', follow, true);
  window.addEventListener('resize', follow);

  // Brings every context button and the open popover up to date. A rebuilt chat has new buttons, so the popover moves
  // to the new button of its message, and closes when the message is no longer shown.
  function refresh() {
    const messages = new Map((state()?.messages ?? []).map((message) => [message.id, message]));
    for (const button of document.querySelectorAll('button.message-context')) {
      const id = Number(/** @type {HTMLButtonElement} */ (button).dataset.contextFor);
      sync(/** @type {HTMLButtonElement} */ (button), messages.get(id) ?? { id });
    }
    if (!open) return;
    if (!open.button.isConnected) {
      const next = /** @type {HTMLButtonElement | null} */ (
        document.querySelector(`button.message-context[data-context-for="${open.id}"]`)
      );
      if (!next) return hide();
      open.button = next;
      next.setAttribute('aria-expanded', 'true');
    }
    draw();
  }

  return {
    // The button of one message, for its row.
    button(message) {
      const button = node('button', 'message-context');
      button.type = 'button';
      button.dataset.contextFor = String(message.id);
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-controls', popover.id);
      button.setAttribute('aria-expanded', String(open?.id === message.id));
      button.append(node('span', 'glyph glyph-context'));
      /** @type {HTMLElement} */ (button.firstChild).setAttribute('aria-hidden', 'true');
      button.addEventListener('click', (event) => {
        if (open?.id === message.id) hide();
        // A click from the keyboard moves the focus into the popover, so that it is read and can be closed.
        else show(message.id, button, { focus: event.detail === 0 });
      });
      sync(button, message);
      if (open?.id === message.id) open.button = button;
      return button;
    },
    refresh,
    hide,
    // A snapshot tells how every context that is not written stands now, so the page's own records of its requests give
    // way to it; a written one never changes and stays. The open popover asks again when nothing is known of its
    // message now: Mu answers with the context as it stands and starts nothing that runs already.
    resync() {
      for (const [id, context] of asked) if (context.status !== 'ready') asked.delete(id);
      if (open && !current(open.id)) void ask(open.id);
    },
  };
}
