// Pending reminders appear twice, in the same rows: all of them in the overview list, where they are edited, and those
// of the open conversation in a dropdown from the note beside the message count. See "Reminders" in
// docs/architecture.md.
import { conversationName } from './model.js';
import { createPicker } from './picker.js';

/**
 * @param {object} options
 * @param {Document} options.document
 * @param {Window} options.window
 * @param {(tag: string, className?: string, text?: any) => any} options.node
 * @param {(path: string, options?: RequestInit) => Promise<any>} options.request Calls the API with the user's credential.
 * @param {() => any} options.getState The workspace as the dashboard holds it.
 * @param {(reminders: any[]) => void} options.setReminders Replaces the reminders of that workspace.
 * @param {() => any} options.currentConversation The open conversation.
 * @param {(tag: string, className: string, id: string, text?: string) => HTMLElement} options.agentName
 * @param {(id: string) => void} options.openConversation
 */
export function createReminders({
  document,
  window,
  node,
  request,
  getState,
  setReminders,
  currentConversation,
  agentName,
  openConversation,
}) {
  /** @type {(id: string) => any} */
  const $ = (id) => document.getElementById(id);
  let reminderEditing = null;
  let reminderConfirming = null;
  let reminderSignature = '';
  let reminderPickerId = 0;
  // What the user is told when the reminder they were editing was posted or cancelled first, with what they had typed.
  let reminderNotice = null;
  // The reminder each open form was made from, to tell when it was changed elsewhere meanwhile.
  const reminderBases = new WeakMap();
  const reminderErrors = new Map();

  const reminderPath = (reminder) => `/api/reminders/${encodeURIComponent(reminder.id)}`;
  /** @param {'' | 'daily' | 'weekdays' | null | undefined} recurrence */
  function reminderRepeatDescription(recurrence) {
    switch (recurrence) {
      case '':
      case undefined:
      case null:
        return 'once';
      case 'daily':
        return 'daily';
      case 'weekdays':
        return 'on weekdays';
    }
  }

  // The service answers with the reminder as it is now, or, for a removal, as it was; the stream brings the same.
  function applyReminder(reminder, removed = false) {
    const others = (getState().reminders ?? []).filter((item) => item.id !== reminder.id);
    setReminders(removed ? others : others.concat(reminder).sort(compareReminders));
  }
  const compareReminders = (a, b) => a.dueAt.localeCompare(b.dueAt) || a.createdAt.localeCompare(b.createdAt);

  // Rebuilding the rows drops the focus; it goes back to the control that the user was working with.
  const focusReminderControl = (list, id, action) =>
    list?.querySelector(`[data-reminder="${id}"] [data-action="${action}"]`)?.focus();

  // The notice and the typed values when the edited reminder is gone, and when it was changed elsewhere.
  function lostEditNotice(form) {
    const base = form && reminderBases.get(form);
    if (!base) return { text: 'The reminder you were editing was posted or cancelled before your change was saved.' };
    const typed = [
      ['Time', form.elements.at.value.trim(), base.at],
      ['Agent', form.elements.agentId.value, base.agentId],
      ['Text', form.elements.text.value.trim(), base.text],
      ['Repeat', reminderRepeatDescription(form.elements.recurrence.value), reminderRepeatDescription(base.recurrence)],
    ].filter(([, value, was]) => value !== was);
    return {
      text: `The reminder for ${base.due} was posted or cancelled before your change was saved.`,
      draft: typed.map(([name, value]) => `${name}: ${value}`).join('\n'),
    };
  }

  function markReminderStale(form, current) {
    const base = reminderBases.get(form);
    const notice = form.querySelector('.reminder-stale');
    const recurrenceChanged = (base.recurrence ?? null) !== (current.recurrence ?? null);
    const changed = ['at', 'agentId', 'text'].some((key) => base[key] !== current[key]) || recurrenceChanged;
    const recurrence = recurrenceChanged ? ` Recurrence is now ${reminderRepeatDescription(current.recurrence)}.` : '';
    notice.hidden = !changed;
    notice.textContent = changed
      ? `Changed elsewhere while you edit: now ${current.due}, for @${current.agentId}: ${current.text}${recurrence} Fields you change here replace it; the others keep the new value.`
      : '';
  }

  async function removeReminder(reminder) {
    reminderConfirming = null;
    reminderErrors.delete(reminder.id);
    try {
      await request(reminderPath(reminder), { method: 'DELETE', body: '{}' });
      applyReminder(reminder, true);
    } catch (error) {
      reminderErrors.set(reminder.id, `Could not remove the reminder: ${error.message}`);
    }
    renderReminders();
  }

  // Removing asks first, on the row itself, as deleting a focus-list card does.
  function reminderConfirmation(reminder) {
    const box = node('div', 'reminder-confirm');
    const keep = node('button', 'text-button', 'Keep');
    const remove = node('button', 'text-button danger', 'Remove');
    keep.dataset.confirm = 'keep';
    remove.dataset.confirm = 'remove';
    for (const button of [keep, remove]) button.type = 'button';
    keep.addEventListener('click', () => {
      const list = keep.closest('.reminder-rows');
      reminderConfirming = null;
      renderReminders();
      focusReminderControl(list, reminder.id, 'remove');
    });
    remove.addEventListener('click', () => void removeReminder(reminder));
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      keep.click();
    });
    box.append(node('span', 'reminder-confirm-text', 'Remove this reminder?'), keep, remove);
    return box;
  }

  // The agents a reminder can mention: members of its conversation that still take turns, and the one it has.
  function reminderAgents(reminder) {
    const state = getState();
    const members = state.conversations.find((item) => item.id === reminder.conversationId)?.members ?? [];
    return state.agents.filter(
      (agent) => agent.id === reminder.agentId || (members.includes(agent.id) && agent.status !== 'stopped'),
    );
  }

  function reminderEditor(reminder) {
    const form = node('form', 'reminder-form');
    form.dataset.reminderForm = reminder.id;
    reminderBases.set(form, reminder);
    const field = (label, control) => {
      const wrapper = node('label', 'reminder-field');
      wrapper.append(node('span', 'reminder-field-label', label), control);
      return wrapper;
    };
    const time = node('input', 'reminder-input');
    time.type = 'text';
    time.name = 'at';
    time.value = reminder.at;
    time.autocomplete = 'off';
    time.spellcheck = false;
    const recurrenceField = node('div', 'reminder-field');
    recurrenceField.append(node('span', 'reminder-field-label', 'Repeat'));
    const recurrence = createPicker(recurrenceField, {
      id: `reminder-recurrence-${(reminderPickerId += 1)}`,
      label: 'Repeat',
      options: [
        ['', 'Once'],
        ['daily', 'Every day'],
        ['weekdays', 'Weekdays'],
      ],
      value: reminder.recurrence ?? '',
    });
    recurrence.name = 'recurrence';
    const agentField = node('div', 'reminder-field');
    agentField.append(node('span', 'reminder-field-label', 'Agent'));
    const agent = createPicker(agentField, {
      id: `reminder-agent-${(reminderPickerId += 1)}`,
      label: 'Agent',
      options: reminderAgents(reminder).map((item) => [
        item.id,
        item.status === 'stopped' ? `${item.id} (retired)` : item.id,
      ]),
      value: reminder.agentId,
    });
    agent.name = 'agentId';
    const text = node('textarea', 'reminder-input reminder-textarea');
    text.name = 'text';
    text.rows = 3;
    text.maxLength = 2000;
    text.value = reminder.text;
    const error = node('p', 'reminder-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const stale = node('p', 'reminder-hint reminder-stale');
    stale.setAttribute('role', 'status');
    stale.hidden = true;
    const cancel = node('button', 'text-button', 'Cancel');
    cancel.type = 'button';
    const save = node('button', 'text-button reminder-save', 'Save');
    save.type = 'submit';
    const close = () => {
      reminderEditing = null;
      renderReminders();
      focusReminderControl($('reminder-list'), reminder.id, 'edit');
    };
    cancel.addEventListener('click', close);
    form.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const changes = {};
      if (time.value.trim() !== reminder.at) changes.at = time.value.trim();
      if ((recurrence.value || null) !== (reminder.recurrence ?? null)) changes.recurrence = recurrence.value || null;
      if (agent.value !== reminder.agentId) changes.agentId = agent.value;
      if (text.value.trim() !== reminder.text) changes.text = text.value;
      if (!Object.keys(changes).length) return close();
      save.disabled = true;
      try {
        applyReminder(await request(reminderPath(reminder), { method: 'PATCH', body: JSON.stringify(changes) }));
        reminderEditing = null;
        renderReminders();
        focusReminderControl($('reminder-list'), reminder.id, 'edit');
      } catch (failure) {
        error.textContent = failure.message;
        error.hidden = false;
        save.disabled = false;
      }
    });
    const hint = node(
      'p',
      'reminder-hint',
      'A date and time with a zone or an offset, such as 2026-12-07 20:40 Europe/Berlin or 2026-12-07 20:40 +01:00.',
    );
    const actions = node('div', 'reminder-actions');
    actions.append(cancel, save);
    form.append(field('Time', time), hint, recurrenceField, agentField, field('Text', text), stale, error, actions);
    return form;
  }

  function reminderRow(reminder, { editable }) {
    const row = node('article', 'reminder-row');
    row.dataset.reminder = reminder.id;
    if (editable && reminderEditing === reminder.id) {
      row.classList.add('editing');
      row.append(reminderEditor(reminder));
      return row;
    }
    const time = node('time', 'reminder-time', reminder.due);
    time.dateTime = reminder.dueAt;
    const meta = node('p', 'reminder-meta');
    if (editable) {
      const conversation = getState().conversations.find((item) => item.id === reminder.conversationId);
      const where = node(
        'button',
        'reminder-where',
        conversation ? conversationName(conversation) : reminder.conversationId,
      );
      where.type = 'button';
      where.title = 'Open the conversation';
      where.addEventListener('click', () => openConversation(reminder.conversationId));
      meta.append(where, ' · ');
    }
    meta.append('for ', agentName('span', 'reminder-agent', reminder.agentId, `@${reminder.agentId}`));
    if (reminder.recurrence) meta.append(' · repeats ', reminderRepeatDescription(reminder.recurrence));
    const actions = node('div', 'reminder-actions');
    if (reminderConfirming === reminder.id) {
      actions.append(reminderConfirmation(reminder));
    } else {
      if (editable) {
        const edit = node('button', 'text-button', 'Edit');
        edit.type = 'button';
        edit.dataset.action = 'edit';
        edit.setAttribute('aria-label', `Edit the reminder for ${reminder.due}`);
        edit.addEventListener('click', () => {
          reminderEditing = reminder.id;
          reminderErrors.delete(reminder.id);
          renderReminders();
          $('reminder-list').querySelector(`[data-reminder-form="${reminder.id}"] input`)?.focus();
        });
        actions.append(edit);
      }
      const remove = node('button', 'text-button', 'Remove');
      remove.type = 'button';
      remove.dataset.action = 'remove';
      remove.setAttribute('aria-label', `Remove the reminder for ${reminder.due}`);
      remove.addEventListener('click', () => {
        reminderConfirming = reminder.id;
        reminderErrors.delete(reminder.id);
        const list = row.parentElement;
        renderReminders();
        list?.querySelector(`[data-reminder="${reminder.id}"] [data-confirm="keep"]`)?.focus();
      });
      actions.append(remove);
    }
    row.append(time, meta, node('p', 'reminder-text', reminder.text));
    if (reminderErrors.has(reminder.id)) {
      const error = node('p', 'reminder-error', reminderErrors.get(reminder.id));
      error.setAttribute('role', 'alert');
      row.append(error);
    }
    row.append(actions);
    return row;
  }

  // The dropdown opens under its note, whose place changes with the width of the header.
  $('conversation-reminder-list').addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    const note = $('conversation-reminders').getBoundingClientRect();
    $('conversation-reminder-list').style.top = `${note.bottom + 8}px`;
    $('conversation-reminder-list').style.right = `${Math.max(12, window.innerWidth - note.right)}px`;
  });
  $('conversation-reminder-list').addEventListener('toggle', (event) =>
    $('conversation-reminders').setAttribute('aria-expanded', String(event.newState === 'open')),
  );

  function renderReminderNotice() {
    const box = $('reminders-notice');
    box.hidden = !reminderNotice;
    if (!reminderNotice) return box.replaceChildren();
    const dismiss = node('button', 'text-button', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => {
      reminderNotice = null;
      renderReminders();
    });
    box.replaceChildren(
      node('p', '', reminderNotice.text),
      ...(reminderNotice.draft ? [node('p', 'reminder-notice-draft', reminderNotice.draft)] : []),
      dismiss,
    );
  }

  function renderReminders(conversation = currentConversation()) {
    const state = getState();
    const all = state.reminders ?? [];
    const here = all.filter((reminder) => reminder.conversationId === conversation?.id);
    const editingForm = $('reminder-list').querySelector('.reminder-row.editing form');
    if (reminderEditing && !all.some((reminder) => reminder.id === reminderEditing)) {
      reminderNotice = lostEditNotice(editingForm);
      reminderEditing = null;
    }
    if (reminderConfirming && !all.some((reminder) => reminder.id === reminderConfirming)) reminderConfirming = null;
    const note = $('conversation-reminders');
    note.hidden = !here.length;
    $('reminders-section').hidden = !all.length && !reminderNotice;
    $('reminders-count').textContent = all.length;
    // The rows are built again only when something they show changed, so that a hovered or focused control, or a form
    // being filled in, is not replaced by a state update that does not concern reminders.
    const signature = JSON.stringify([
      all,
      conversation?.id,
      conversation?.members,
      reminderEditing,
      reminderConfirming,
      reminderNotice,
      [...reminderErrors],
      state.agents.map((agent) => [agent.id, agent.status]),
      state.conversations.map((item) => [item.id, item.name]),
    ]);
    if (signature === reminderSignature) return;
    reminderSignature = signature;
    if (!here.length) {
      note.textContent = '';
      $('conversation-reminder-list').hidePopover();
    } else {
      note.textContent =
        here.length === 1 ? `Reminder ${here[0].due}` : `${here.length} reminders, next ${here[0].due}`;
    }
    const editing = $('reminder-list').querySelector('.reminder-row.editing');
    renderReminderNotice();
    $('conversation-reminder-rows').replaceChildren(
      ...here.map((reminder) => reminderRow(reminder, { editable: false })),
    );
    // A form being filled in stays as it is while the rest of the list changes.
    $('reminder-list').replaceChildren(
      ...all.map((reminder) => {
        if (!editing || editing.dataset.reminder !== reminder.id || reminderEditing !== reminder.id)
          return reminderRow(reminder, { editable: true });
        markReminderStale(editing.querySelector('form'), reminder);
        return editing;
      }),
    );
  }

  return { render: renderReminders };
}
