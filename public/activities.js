// The focus list. Rendering is paused while the user types in a card or drags one, because a rebuilt list would drop the
// input or the dragged card; the next render after the gesture catches up.
import { activityOfTask, archivedActivities, laneActivities, moveActivity, taskSquare } from './model.js';
import { createPicker } from './picker.js';

/**
 * @param {object} options
 * @param {Document} options.document
 * @param {Window} options.window
 * @param {(tag: string, className?: string, text?: any) => any} options.node
 * @param {(path: string, options?: RequestInit) => Promise<any>} options.request Calls the API with the user's credential.
 * @param {() => any} options.getState The workspace as the dashboard holds it.
 * @param {(id: string, message: string) => void} options.showError
 * @param {(message: string) => void} options.toast
 * @param {(id: string) => void} options.revealTask
 * @param {() => HTMLElement | null} options.focusedElement
 * @param {string} options.checkIcon The markup of the check mark, which the task cards show too.
 */
export function createActivities({
  document,
  window,
  node,
  request,
  getState,
  showError,
  toast,
  revealTask,
  focusedElement,
  checkIcon,
}) {
  /** @type {(id: string) => any} */
  const $ = (id) => document.getElementById(id);
  /** @type {(selector: string) => NodeListOf<HTMLElement>} */
  const $$ = (selector) => document.querySelectorAll(selector);
  const activityLaneNames = ['focus', 'control'];
  let activityEditor = null;
  let activityDrag = null;
  let confirmingDelete = null;
  let showActivityArchive = false;

  // A dropped card moves on the page at once. The stream's next change of the list replaces the guess, and a failed
  // request drops it, so a move that was not saved does not stay on screen.
  let optimisticActivities = null;
  const shownActivities = () => optimisticActivities ?? getState().activities;

  // Resolves to whether the change was saved; the stream then brings the saved list. A failure is shown on the page.
  // Either way the list is drawn again, which closes the editor or the question that started the request.
  async function activityRequest(path, method, body = {}) {
    try {
      await request(path, { method, body: JSON.stringify(body) });
      return true;
    } catch (error) {
      showError('page-error', `Could not update the focus list: ${error.message}`);
      optimisticActivities = null;
      return false;
    } finally {
      renderActivities();
    }
  }

  const changeActivity = (id, body) => activityRequest(`/api/activities/${encodeURIComponent(id)}`, 'PATCH', body);

  function taskSquares(activity) {
    const squares = node('div', 'activity-squares');
    for (const taskId of activity.taskIds) {
      const task = getState().tasks?.find((candidate) => candidate.id === taskId);
      if (!task) continue;
      const { state: kind, label } = taskSquare(task);
      const square = node('button', `task-square ${kind}`);
      square.type = 'button';
      square.dataset.task = task.id;
      square.setAttribute('aria-label', `${task.title} (${label.toLowerCase()})`);
      const tip = node('span', 'task-square-tip');
      tip.append(node('strong', '', task.title), node('span', '', label));
      square.append(tip);
      square.addEventListener('click', () => revealTask(task.id));
      squares.append(square);
    }
    return squares;
  }

  // Commits on Enter or blur, discards on Escape. An unchanged or empty entry makes no request.
  function textEditor(initial, commit, cancel) {
    const input = node('input', 'activity-input');
    input.type = 'text';
    input.value = initial;
    input.maxLength = 200;
    input.setAttribute('aria-label', 'Activity text');
    let finished = false;
    const finish = (accept) => {
      if (finished) return;
      finished = true;
      activityEditor = null;
      const text = input.value.trim();
      if (accept && text && text !== initial) commit(text);
      else cancel();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    return input;
  }

  function activityCard(activity) {
    const card = node('article', 'activity-card');
    card.dataset.activity = activity.id;
    card.draggable = true;
    const check = node('button', 'check-button activity-check');
    check.type = 'button';
    check.setAttribute('aria-label', `Check off: ${activity.text}`);
    check.title = 'Check off';
    check.innerHTML = checkIcon;
    check.addEventListener('click', async () => {
      if (await changeActivity(activity.id, { checked: true })) toast('Checked off. Find it in the archive.');
    });
    const body = node('div', 'activity-body');
    const text = node('span', 'activity-text', activity.text);
    text.title = 'Double-click to edit';
    text.addEventListener('dblclick', () => {
      activityEditor = { id: activity.id };
      card.draggable = false;
      const input = textEditor(
        activity.text,
        (value) => changeActivity(activity.id, { text: value }),
        renderActivities,
      );
      text.replaceWith(input);
      input.focus();
      input.select();
    });
    body.append(text);
    if (activity.taskIds.length) body.append(taskSquares(activity));
    if (activity.id === confirmingDelete) {
      card.draggable = false;
      card.classList.add('confirming');
      body.append(deleteConfirmation(activity));
    }
    const remove = node('button', 'activity-delete', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Delete: ${activity.text}`);
    remove.title = 'Delete';
    remove.addEventListener('click', () => {
      confirmingDelete = activity.id;
      drawActivities();
      focusConfirmation('cancel');
    });
    card.append(check, body, remove);
    card.addEventListener('dragstart', (event) => {
      activityDrag = activity.id;
      card.classList.add('dragging');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', activity.id);
      }
    });
    card.addEventListener('dragend', () => {
      activityDrag = null;
      clearDropMarks();
      renderActivities();
    });
    return card;
  }

  // Deleting asks first, on the card itself: a modal would take the user away from the list for a small action.
  function deleteConfirmation(activity) {
    const box = node('div', 'activity-confirm');
    const cancel = node('button', 'text-button', 'Cancel');
    const confirm = node('button', 'text-button danger', 'Delete');
    cancel.dataset.confirm = 'cancel';
    confirm.dataset.confirm = 'delete';
    for (const button of [cancel, confirm]) button.type = 'button';
    cancel.addEventListener('click', () => {
      confirmingDelete = null;
      drawActivities();
    });
    confirm.addEventListener('click', async () => {
      confirmingDelete = null;
      await activityRequest(`/api/activities/${encodeURIComponent(activity.id)}`, 'DELETE');
    });
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancel.click();
    });
    box.append(node('span', 'activity-confirm-text', 'Delete this activity?'), cancel, confirm);
    return box;
  }

  function focusConfirmation(which) {
    /** @type {HTMLElement | null} */ (document.querySelector(`.activity-confirm [data-confirm="${which}"]`))?.focus();
  }

  function newActivityCard(lane) {
    const card = node('article', 'activity-card editing');
    card.dataset.newActivity = lane;
    card.append(
      node('span', 'check-button activity-check placeholder'),
      textEditor('', (text) => activityRequest('/api/activities', 'POST', { text, lane }), renderActivities),
    );
    return card;
  }

  function clearDropMarks() {
    for (const element of $$('.activity-drop')) element.remove();
    for (const element of $$('.lane-cards.drop-target')) element.classList.remove('drop-target');
  }

  // Cards flow down each column in turn, like tasks and agents. A dropped card lands after every card in an earlier
  // column and after every card above the pointer in its own column.
  function dropTarget(container, clientX, clientY) {
    const columns = Number.parseInt(window.getComputedStyle(container).columnCount, 10) || 1;
    const area = container.getBoundingClientRect();
    const width = area.width / columns;
    const columnOf = (x) => (width > 0 ? Math.min(columns - 1, Math.max(0, Math.floor((x - area.left) / width))) : 0);
    const cards = [...container.querySelectorAll('.activity-card:not(.dragging)')];
    // Above the container (on the lane's header) the card goes first, whichever column the pointer is over.
    const column = clientY < area.top ? 0 : columnOf(clientX);
    const index = cards.filter((card) => {
      const box = card.getBoundingClientRect();
      const cardColumn = columnOf(box.left + 1);
      return cardColumn < column || (cardColumn === column && clientY > box.top + box.height / 2);
    }).length;
    const next = cards[index]?.getBoundingClientRect();
    const previous = cards[index - 1]?.getBoundingClientRect();
    // The marker is a line above the card that follows the drop, or below the one before it.
    const line =
      next && columnOf(next.left + 1) === column
        ? { box: next, top: next.top - area.top - 6 }
        : previous
          ? { box: previous, top: previous.bottom - area.top + 4 }
          : { box: area, top: 0 };
    return { index, line: { top: line.top, left: line.box.left - area.left, width: line.box.width } };
  }

  // The whole lane box takes the drop, not only its card container: a lane is as tall as its neighbour, so the box has
  // room below, above and around its cards, and a card dropped there would otherwise snap back without a word.
  function enableLaneDrop(box) {
    const container = box.querySelector('[data-lane-cards]');
    const lane = container.dataset.laneCards;
    box.addEventListener('dragover', (event) => {
      if (!activityDrag) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      clearDropMarks();
      container.classList.add('drop-target');
      const { line } = dropTarget(container, event.clientX, event.clientY);
      const mark = node('div', 'activity-drop');
      Object.assign(mark.style, { top: `${line.top}px`, left: `${line.left}px`, width: `${line.width}px` });
      container.append(mark);
    });
    box.addEventListener('dragleave', (event) => {
      if (!box.contains(event.relatedTarget)) clearDropMarks();
    });
    box.addEventListener('drop', (event) => {
      if (!activityDrag) return;
      event.preventDefault();
      const id = activityDrag;
      const position = dropTarget(container, event.clientX, event.clientY).index + 1;
      activityDrag = null;
      clearDropMarks();
      const unchanged =
        laneActivities(shownActivities(), lane).findIndex((activity) => activity.id === id) + 1 === position;
      if (unchanged) {
        drawActivities();
        return;
      }
      optimisticActivities = moveActivity(shownActivities(), id, lane, position);
      drawActivities();
      // activityRequest reports its own failures, so the promise never rejects.
      void changeActivity(id, { lane, position });
    });
  }

  function renderActivities() {
    if (activityEditor || activityDrag) return;
    drawActivities();
  }

  function drawActivities() {
    const focusedConfirmation = focusedElement()?.closest('.activity-confirm') && focusedElement()?.dataset.confirm;
    const activities = shownActivities();
    if (!activities.some((activity) => activity.id === confirmingDelete && !activity.checkedAt))
      confirmingDelete = null;
    const open = activities.filter((activity) => !activity.checkedAt);
    $('activities-count').textContent = open.length;
    for (const lane of activityLaneNames) {
      const container = document.querySelector(`[data-lane-cards="${lane}"]`);
      const cards = laneActivities(activities, lane).map(activityCard);
      if (activityEditor?.lane === lane) cards.push(newActivityCard(lane));
      container.replaceChildren(...cards);
      if (!cards.length)
        container.append(node('p', 'lane-empty', lane === 'focus' ? 'Nothing on you.' : 'Nothing to wait for.'));
    }
    if (focusedConfirmation) focusConfirmation(focusedConfirmation);
    const done = archivedActivities(activities);
    $('activity-archive-count').hidden = !done.length;
    $('activity-archive-count').textContent = String(done.length);
    $('activity-archive-toggle').setAttribute('aria-pressed', String(showActivityArchive));
    $('activity-archive').hidden = !showActivityArchive;
    $('activity-archive-empty').hidden = done.length > 0;
    $('activity-archive-list').replaceChildren(
      ...done.map((activity) => {
        const item = node('li', 'archive-item');
        item.dataset.archivedActivity = activity.id;
        const text = node('span', 'archive-text', activity.text);
        const when = node('time', 'archive-date', new Date(activity.checkedAt).toLocaleDateString());
        when.dateTime = activity.checkedAt;
        const restore = node('button', 'text-button', 'Restore');
        restore.type = 'button';
        restore.setAttribute('aria-label', `Restore: ${activity.text}`);
        restore.addEventListener('click', () => changeActivity(activity.id, { checked: false }));
        item.append(text, taskSquares(activity), when, restore);
        return item;
      }),
    );
  }

  for (const button of $$('[data-add-activity]')) {
    button.addEventListener('click', () => {
      if (activityEditor) return;
      activityEditor = { lane: button.dataset.addActivity };
      drawActivities();
      /** @type {HTMLElement | null} */ (document.querySelector('.activity-card.editing .activity-input'))?.focus();
    });
  }
  for (const box of $$('.activity-lane')) enableLaneDrop(box);
  $('activity-archive-toggle').addEventListener('click', () => {
    showActivityArchive = !showActivityArchive;
    renderActivities();
  });

  // The dropdown on a task card links the task to one open activity, or to none. A checked-off activity stays listed
  // while the task is linked to it, so the picker never shows a value it has no option for.
  let activityPickerId = 0;
  function activityLink(task) {
    const state = getState();
    const current = activityOfTask(state.activities, task.id);
    const wrapper = node('span', 'activity-link');
    const select = createPicker(wrapper, {
      id: `activity-link-${(activityPickerId += 1)}`,
      label: `Activity of ${task.title}`,
      options: [
        ['', 'No activity'],
        ...(state.activities ?? [])
          .filter((activity) => !activity.checkedAt || activity.id === current?.id)
          .map((activity) => [activity.id, activity.checkedAt ? `${activity.text} (done)` : activity.text]),
      ],
      value: current?.id ?? '',
    });
    wrapper.querySelector('.picker-trigger').prepend(
      Object.assign(node('span', 'activity-link-icon'), {
        innerHTML:
          '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.5-2.5a3 3 0 0 0-4.2-4.2l-.8.8M11.5 8.5a3 3 0 0 0-4.2 0L4.8 11a3 3 0 0 0 4.2 4.2l.8-.8"/></svg>',
      }),
    );
    // The trigger shows only the icon, so the linked activity is named by its tooltip and accessible name instead.
    const trigger = wrapper.querySelector('.picker-trigger');
    const named = current ? `Activity: ${current.text}` : 'Link to an activity';
    trigger.title = named;
    trigger.setAttribute('aria-label', `${named} (task: ${task.title})`);
    wrapper.classList.toggle('linked', Boolean(current));
    select.addEventListener('change', () => {
      if (select.value) void activityRequest(`/api/activities/${select.value}/tasks`, 'POST', { taskId: task.id });
      else void activityRequest(`/api/activities/${current.id}/tasks/${task.id}`, 'DELETE');
    });
    return wrapper;
  }

  return {
    render: renderActivities,
    link: activityLink,
    /** Forgets a dropped card's guessed place. Call it before drawing a list that the service sent. */
    dropMove() {
      optimisticActivities = null;
    },
  };
}
