import { conversationMessages, conversationName, snippet, taskStatusLabels } from './model.js';

// The two layouts share every editor and stream subscription. Only the conversation list changes parent.
export function createWorkspace({
  document,
  window,
  macKeyboard,
  node,
  getState,
  currentConversation,
  listedConversations,
  visible,
  openConversation,
  revealMessage,
  revealTask,
  openVisual,
  navigate,
  setTaskFilter,
  historyLoaded,
  scrollChat,
  toast,
}) {
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  const enabled = () => root.classList.contains('reimagined');
  const chatVisible = () => !$('team-chat').hidden;
  const wide = window.matchMedia('(width >= 1100px)');
  const roomy = window.matchMedia('(width >= 1360px)');
  const docked = () => enabled() && wide.matches;
  const list = $('conversation-list');
  const index = $('chat-index');
  desk('all');
  const jump = $('jump-dialog');
  const query = $('jump-query');
  let indexOpen = roomy.matches;
  let lastChat;
  let filter = 'all';
  let messages = [];

  function layout(active) {
    const log = $('messages');
    const following = chatVisible() && log.scrollHeight - log.scrollTop - log.clientHeight < 70;
    root.classList.toggle('reimagined', active);
    $('layout-switch').setAttribute('aria-checked', String(active));
    $('layout-switch').title = active ? 'Switch to Classic' : 'Switch to Reimagined';
    const container = docked() ? $('side-chats') : $('conversation-browser');
    // A resize notification can arrive after the switch has already applied the new width and the reader opened the list.
    if (list.parentNode !== container) {
      $('conversation-browser').open = false;
      container.append(list);
    }
    if (!active) {
      if (jump.open) jump.close();
      desk('all');
    }
    updateView();
    if (active) updateSummary();
    if (following) scrollChat();
  }

  $('layout-switch').addEventListener('click', () => {
    const active = !enabled();
    window.localStorage.setItem('mu:layout', active ? 'reimagined' : 'classic');
    layout(active);
  });
  window.addEventListener('storage', (event) => {
    if (event.storageArea === window.localStorage && (event.key === 'mu:layout' || event.key === null))
      layout(window.localStorage.getItem('mu:layout') === 'reimagined');
  });
  wide.addEventListener('change', () => {
    if (enabled()) layout(true);
  });
  roomy.addEventListener('change', () => {
    indexOpen = roomy.matches;
    if (enabled()) updateView();
  });

  function desk(name) {
    $('workspace').dataset.show = name;
    for (const tab of document.querySelectorAll('[data-desk]'))
      tab.setAttribute('aria-pressed', String(tab.dataset.desk === name));
  }
  for (const tab of document.querySelectorAll('[data-desk]'))
    tab.addEventListener('click', () => desk(tab.dataset.desk));
  function showTasks() {
    if (enabled() && !['all', 'tasks'].includes($('workspace').dataset.show)) desk('tasks');
  }
  function locate(target, group) {
    if (!target || target.hidden) {
      toast('This item is no longer available.');
      return;
    }
    navigate('workspace');
    desk(group);
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }
  $('day-waiting').addEventListener('click', () => locate($('waiting-section'), 'personal'));
  $('day-ready').addEventListener('click', () => {
    setTaskFilter('ready');
    locate($('task-section'), 'tasks');
  });
  $('day-unread').addEventListener('click', () => {
    const next = list.querySelector('.conversation-option:has(.unread-count)');
    if (next) openConversation(next.dataset.conversation);
  });
  function date() {
    const now = new Date();
    $('day-date').textContent = new Intl.DateTimeFormat(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    }).format(now);
    const elapsed = (now.getHours() * 60 + now.getMinutes()) / 1440;
    // The marker follows the quadratic curve of the sky from midnight to midnight.
    const remaining = 1 - elapsed;
    const point = (start, control, end) =>
      remaining ** 2 * start + 2 * remaining * elapsed * control + elapsed ** 2 * end;
    $('day-position').setAttribute('cx', point(80, 400, 650));
    $('day-position').setAttribute('cy', point(155, 12, 34));
  }
  window.setInterval(date, 60000);
  date();
  function count(id, value) {
    const button = $(id);
    button.querySelector('strong').textContent = value;
    button.disabled = String(value) === '0';
  }
  function updateSummary() {
    if (!enabled() || !getState()) return;
    const unread = $('chat-unread');
    count('day-unread', unread.hidden ? 0 : unread.textContent);
    count('day-ready', getState().tasks?.filter((task) => task.status === 'ready').length ?? 0);
    count('day-waiting', getState().waiting?.length ?? 0);
  }
  function updateWork() {
    if (!enabled()) return;
    updateSummary();
    if (jump.open) drawResults(true);
    if (!index.hidden) drawLinks();
  }
  function updateView() {
    index.hidden = !enabled() || !chatVisible() || !indexOpen;
    $('index-toggle').setAttribute('aria-expanded', String(!index.hidden));
    if (!index.hidden) {
      const id = currentConversation()?.id;
      updateMessages(id && historyLoaded(id) ? conversationMessages(getState().messages, id) : [], id);
      drawLinks();
    }
  }
  $('index-toggle').addEventListener('click', () => {
    const log = $('messages');
    const following = log.scrollHeight - log.scrollTop - log.clientHeight < 70;
    indexOpen = !indexOpen;
    updateView();
    if (following) scrollChat();
    if (indexOpen) $('index-search').focus();
  });
  function closeOverlay() {
    if (roomy.matches || index.hidden) return;
    indexOpen = false;
    updateView();
  }
  document.addEventListener('focusin', (event) => {
    if (!index.contains(event.target) && event.target !== $('index-toggle')) closeOverlay();
  });
  index.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !roomy.matches) {
      closeOverlay();
      $('index-toggle').focus();
    }
  });

  function drawLinks() {
    const id = currentConversation()?.id;
    const state = getState();
    const links = [];
    if (id) {
      for (const task of state.tasks ?? [])
        if (task.conversationId === id && visible('tasks', task))
          links.push({ label: task.title, kind: taskStatusLabels[task.status], open: () => revealTask(task.id) });
      for (const visual of state.visuals ?? [])
        if (visual.conversationId === id && !visual.archivedAt)
          links.push({ label: visual.title, kind: 'Visual', open: () => openVisual(visual.id) });
    }
    $('chat-links').replaceChildren(
      ...links.map(({ label, kind, open }) => {
        const button = node('button', 'index-link');
        button.append(node('small', '', kind), node('span', '', label));
        button.addEventListener('click', open);
        return button;
      }),
    );
  }
  function updateMessages(next, id) {
    if (index.hidden) return;
    if (lastChat !== id) {
      lastChat = id;
      $('index-search').value = '';
      index.scrollTop = 0;
      filter = 'all';
      drawLinks();
    }
    messages = next;
    drawMessages();
  }
  const filters = document.querySelectorAll('[data-index]');
  for (const button of filters)
    button.addEventListener('click', () => {
      filter = button.dataset.index;
      drawMessages();
    });
  $('index-search').addEventListener('input', drawMessages);
  function drawMessages() {
    const results = $('index-list');
    const focused = document.activeElement?.dataset.entry;
    for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.index === filter));
    const needle = $('index-search').value.trim().toLowerCase();
    const entries = [];
    for (const message of messages.toReversed()) {
      const files = message.files?.length || message.images?.length || message.attachment;
      if (
        (filter === 'files' && !files) ||
        (filter === 'mine' && message.from !== 'user') ||
        (filter === 'choices' && !message.choices)
      )
        continue;
      const names = [...(message.files ?? []).map((file) => file.name), message.attachment?.title]
        .filter(Boolean)
        .join(', ');
      const author = message.from === 'user' ? 'You' : '@' + message.from;
      const description = [names, message.text].filter(Boolean).join(' · ');
      if (needle && ![author, '#' + message.id, description].some((text) => text.toLowerCase().includes(needle)))
        continue;
      const button = node('button', 'index-entry');
      button.dataset.entry = message.id;
      const line = node('small', '', author);
      if (files) line.append(node('span', '', 'File'));
      if (message.choices) line.append(node('span', '', 'Choice'));
      line.append(node('span', 'entry-id', '#' + message.id));
      button.append(line, node('span', '', snippet(description, 105)));
      button.addEventListener('click', () => {
        if (!roomy.matches) {
          indexOpen = false;
          updateView();
          $('index-toggle').focus();
        }
        void revealMessage(message.id, message.conversationId);
      });
      entries.push(button);
    }
    results.replaceChildren(...(entries.length ? entries : [node('p', '', 'No matching messages.')]));
    if (focused) entries.find((button) => button.dataset.entry === focused)?.focus({ preventScroll: true });
  }

  function destinations() {
    const state = getState();
    const rows = [];
    const add = (kind, label, open, keywords = '') => rows.push({ kind, label, open, keywords });
    add('Workspace', 'Today', () => locate(document.querySelector('.daybreak'), 'all'));
    add('Workspace', 'Focus list', () => locate($('activities-section'), 'personal'));
    add('Workspace', 'Tasks', () => locate($('task-section'), 'tasks'));
    add('Workspace', 'Team', () => locate(document.querySelector('.team-section'), 'team'));
    for (const link of document.querySelectorAll('.rail-link:not([data-view="workspace"])'))
      add('View', link.getAttribute('aria-label'), () => link.click());
    if (!state) return rows;
    for (const chat of listedConversations()) {
      const direct = chat.kind === 'direct';
      add(
        direct ? 'Agent' : 'Room',
        (direct ? '@' : '# ') + conversationName(chat),
        () => openConversation(chat.id),
        chat.id,
      );
    }
    for (const task of state.tasks ?? [])
      if (visible('tasks', task))
        add('Task', task.title, () => revealTask(task.id), [task.id, ...task.agentIds].join(' '));
    for (const visual of state.visuals ?? [])
      if (!visual.archivedAt) add('Visual', visual.title, () => openVisual(visual.id), visual.agentId);
    for (const [items, kind, attribute] of [
      [state.waiting, 'Waiting', 'waiting'],
      [state.activities, 'My list', 'activity'],
      [state.reminders, 'Reminder', 'reminder'],
    ])
      for (const item of items ?? [])
        if (!item.checkedAt)
          add(kind, item.text, () =>
            locate(
              $('workspace').querySelector('[data-' + attribute + '="' + window.CSS.escape(item.id) + '"]'),
              'personal',
            ),
          );
    return rows;
  }

  let matches = [];
  let selected = 0;
  function highlight(next) {
    const items = $('jump-results').children;
    items[selected]?.setAttribute('aria-selected', 'false');
    selected = next;
    if (!items[selected]) {
      query.removeAttribute('aria-activedescendant');
      return;
    }
    items[selected].setAttribute('aria-selected', 'true');
    query.setAttribute('aria-activedescendant', items[selected].id);
    items[selected].scrollIntoView({ block: 'nearest' });
  }
  function choose(i) {
    const result = matches[i];
    if (!result) return;
    jump.close();
    result.open();
  }
  function drawResults(preserve = false) {
    const previous = preserve && matches[selected];
    const needle = query.value.trim().toLowerCase();
    matches = destinations().filter(({ kind, label, keywords }) =>
      [label, kind, keywords].some((text) => text.toLowerCase().includes(needle)),
    );
    $('jump-results').replaceChildren(
      ...matches.map(({ kind, label }, i) => {
        const row = node('div', 'jump-option');
        row.id = 'destination-' + i;
        row.setAttribute('role', 'option');
        row.append(node('span', '', label), node('small', '', kind));
        row.addEventListener('click', () => choose(i));
        return row;
      }),
    );
    $('jump-empty').hidden = matches.length > 0;
    const position = previous
      ? matches.findIndex(
          (row) => row.kind === previous.kind && row.label === previous.label && row.keywords === previous.keywords,
        )
      : 0;
    highlight(Math.max(0, position));
  }
  function openMenu() {
    query.value = '';
    jump.showModal();
    drawResults();
    query.focus();
  }
  $('jump-key').textContent = macKeyboard ? '⌘ K' : 'Ctrl K';
  $('jump-trigger').addEventListener('click', openMenu);
  $('jump-close').addEventListener('click', () => jump.close());
  jump.addEventListener('click', (event) => {
    if (event.target === jump) jump.close();
  });
  query.addEventListener('input', () => drawResults());
  query.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      choose(selected);
    }
    if (matches.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      highlight((selected + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (
      !enabled() ||
      event.isComposing ||
      event.repeat ||
      event.altKey ||
      event.shiftKey ||
      event.key.toLowerCase() !== 'k'
    )
      return;
    if (macKeyboard ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    if (document.querySelector('dialog[open]')) return;
    event.preventDefault();
    openMenu();
  });
  layout(enabled());
  return { docked, showTasks, updateView, updateMessages, updateWork, updateSummary };
}
