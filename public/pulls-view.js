import { createPicker } from './picker.js';
import { adapterLabels } from './model.js';
import { watchSyntax } from './pull-highlight.js';
import { pullKey, pullLabel, pullFromHash, pullURL } from './pull-link.js';
import { createDiff, anchorLabel } from './pull-diff.js';
import { createGuide } from './pull-story.js';
import { createAngles } from './pull-angles.js';
import { createContext } from './pull-context.js';
import { createScenes } from './pull-scene.js';

export function createPullsView({ document, node, request, openConversation, observeSyntax = watchSyntax }) {
  const root = document.getElementById('pulls');
  const win = document.defaultView;
  let generation = 0;
  let timer;
  let syntax;
  let disposeScenes;
  const error = node('p', 'pr-error');
  error.setAttribute('role', 'alert');
  const main = node('div', 'pr-main');
  const frame = node('div', 'pr-frame');
  frame.append(error, main);
  root.append(frame);
  function button(label, style, action) {
    const b = node('button', style, label);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }
  function link(label, href, style = '') {
    const a = node('a', style, label);
    a.href = href;
    return a;
  }
  function flow(...children) {
    const row = node('div', 'pr-flow');
    row.append(...children);
    return row;
  }
  function hide() {
    generation++;
    disposeScenes?.();
    disposeScenes = null;
    syntax?.disconnect();
    win.clearTimeout(timer);
  }
  function report(version, problem) {
    if (version === generation) error.textContent = problem.message;
  }
  function post(action, data) {
    return request('/api/pulls/' + action, { method: 'POST', body: JSON.stringify(data) });
  }
  function stats(plus, minus) {
    const bar = node('span', 'pr-bar');
    const total = plus + minus;
    if (total) {
      const add = node('i', 'pr-plus');
      const del = node('i', 'pr-minus');
      add.style.flexGrow = String(plus);
      del.style.flexGrow = String(minus);
      bar.append(add, del);
    }
    return flow(node('span', 'pr-plus', '+' + plus), node('span', 'pr-minus', '−' + minus), bar);
  }
  function show(hash, { refresh = false, snapshot = undefined, runId = undefined } = {}) {
    hide();
    const version = generation;
    error.textContent = '';
    const key = pullFromHash(hash);
    if (!key) {
      void library(version).catch((e) => report(version, e));
      return;
    }
    if (!runId)
      main.replaceChildren(
        link('← Pull requests', '#pulls', 'pr-back'),
        node('p', 'pr-empty', 'Opening ' + pullLabel(key) + '…'),
      );
    void post('open', { url: pullURL(key), refresh, snapshot })
      .then((pr) => {
        if (version === generation) detail(version, pr, runId);
      })
      .catch((e) => {
        if (version !== generation) return;
        main.replaceChildren(
          link('← Pull requests', '#pulls', 'pr-back'),
          button('Try again', 'button secondary', () => show(hash, { refresh, snapshot })),
        );
        report(version, e);
      });
  }
  async function library(version) {
    const shelf = node('div', 'pr-shelf');
    main.replaceChildren(shelf);
    const form = node('form', 'pr-flow');
    const input = node('input', 'pr-input');
    input.type = 'url';
    input.required = true;
    input.placeholder = 'https://github.com/owner/repo/pull/123';
    input.setAttribute('aria-label', 'GitHub pull request URL');
    const submit = node('button', 'button primary', 'Import');
    submit.type = 'submit';
    form.append(input, submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const key = pullKey(input.value.trim());
      if (!key) {
        error.textContent = 'Paste a GitHub pull request URL.';
        input.focus();
        return;
      }
      win.location.hash = '#pulls/' + key;
    });
    shelf.append(node('h1', '', 'Pull requests'), form, node('h2', 'pr-kicker', 'Recently opened'));
    const list = await request('/api/pulls');
    if (version !== generation) return;
    if (!list.length)
      shelf.append(
        node('p', 'pr-empty', 'Import a link above or use the lens beside a pull request in chat or a task.'),
      );
    for (const pr of list) {
      const item = link('', '#pulls/' + pr.key, 'pr-entry');
      const title = node('div', 'pr-entry-title');
      title.append(
        node('small', 'pr-kicker', pullLabel(pr.key)),
        node('strong', '', pr.title),
        node('small', '', pr.branch + ' → ' + pr.base + ' · ' + new Date(pr.opened).toLocaleString()),
      );
      item.append(
        title,
        stats(pr.additions, pr.deletions),
        node('span', 'pr-state', pr.status === 'unread' ? 'Diff' : pr.status),
      );
      shelf.append(item);
    }
  }

  function detail(version, pr, runId) {
    const hash = '#pulls/' + pr.key;
    const page = node('div', 'pr-page');
    main.replaceChildren(page);
    const header = node('header', 'pr-head');
    const external = link(pullLabel(pr.key) + ' ↗', pr.url, 'pr-external');
    external.target = '_blank';
    external.rel = 'noopener noreferrer';
    const breadcrumb = flow(link('← Pull requests', '#pulls'), external);
    const controls = flow();
    const rerender = (options) => show(hash, { snapshot: pr.snapshot, ...options });
    const revision = createPicker(controls, {
      id: 'pr-revision',
      label: 'Saved revision',
      value: String(pr.snapshot),
      options: pr.revisions.map(({ id, head }) => [
        String(id),
        head.slice(0, 8) + (id === pr.latest ? ' · latest saved' : ' · #' + id),
      ]),
    });
    revision.addEventListener('change', () => rerender({ snapshot: Number(revision.value) }));
    controls.append(button('Refresh', 'pr-btn', () => show(hash, { refresh: true })));
    const current = runId ? pr.runs.find((run) => run.id === runId) : pr.runs[0];
    if (pr.runs.length > 1) {
      const runs = createPicker(controls, {
        id: 'pr-run',
        label: 'Analysis run',
        value: current.id,
        options: pr.runs.map((run) => [run.id, new Date(run.created).toLocaleString() + ' · ' + run.status]),
      });
      runs.addEventListener('change', () => rerender({ runId: runs.value }));
    }
    const form = node('form', 'pr-start');
    form.hidden = true;
    const fields = flow();
    const adapter = createPicker(fields, {
      id: 'pr-adapter',
      label: 'Analysis harness',
      value: '',
      options: [['', 'Choose harness'], ...pr.adapters.map((name) => [name, adapterLabels[name]])],
    });
    adapter.required = true;
    const model = createPicker(fields, {
      id: 'pr-model',
      label: 'Analysis model',
      value: '',
      options: [['', 'Choose model']],
    });
    model.disabled = true;
    const manual = node('input', 'pr-input');
    manual.placeholder = 'Exact model ID';
    manual.setAttribute('aria-label', 'Exact model ID');
    manual.maxLength = 100;
    manual.pattern = '[A-Za-z0-9][A-Za-z0-9._:@\\/\\-]{0,99}';
    manual.title = 'Use a model ID with no spaces, starting with a letter or digit.';
    manual.hidden = true;
    const start = node('button', 'button primary', 'Start analysis');
    start.type = 'submit';
    start.disabled = true;
    const warning = node('small', 'pr-warning');
    warning.setAttribute('role', 'status');
    const notice = node('small', '');
    const access = {
      codex: 'Codex can read local files and has open network access. Escalation is disabled.',
      claude: 'Claude Code runs without a sandbox, with your user permissions. Choose it only for trusted changes.',
      pi: 'pi can read local files. Network access is limited to configured local ports.',
    };
    fields.append(manual, start);
    form.append(fields, notice, warning);
    const custom = ':custom';
    function updateModel() {
      manual.hidden = model.value !== custom;
      manual.required = !manual.hidden;
      start.disabled = model.disabled || (model.required && !model.value);
    }
    model.addEventListener('change', () => {
      updateModel();
      if (!manual.hidden) win.queueMicrotask(() => manual.focus());
    });
    let query = 0;
    adapter.addEventListener('change', async () => {
      const name = adapter.value;
      const requestId = ++query;
      warning.textContent = '';
      notice.textContent = name ? 'The model receives the diff. ' + access[name] : '';
      notice.classList.toggle('pr-warning', name === 'claude');
      manual.value = '';
      model.disabled = true;
      model.replaceChildren(new win.Option(name ? 'Loading models…' : 'Choose model', ''));
      updateModel();
      if (!name) return;
      try {
        const result = await request('/api/pulls/models?adapter=' + encodeURIComponent(name));
        if (requestId !== query || generation !== version) return;
        model.required = name === 'pi';
        model.replaceChildren(
          new win.Option(model.required ? 'Choose model' : 'CLI default', ''),
          ...result.models.map((id) => new win.Option(id, id)),
          new win.Option('Enter model ID…', custom),
        );
        model.disabled = false;
        warning.textContent =
          result.warning ??
          (model.required && !result.models.length ? 'No models listed. Enter a provider/model ID.' : '');
        updateModel();
      } catch (e) {
        if (requestId !== query || generation !== version) return;
        model.replaceChildren(new win.Option('Models unavailable', ''));
        warning.textContent = e.message + ' Select a harness again to retry.';
      }
    });
    const analyze = button(current ? 'Analyze again' : 'Analyze', 'button primary', () => {
      form.hidden = !form.hidden;
      if (!form.hidden) adapter.focus();
    });
    const analyzing = (running) => {
      analyze.classList.toggle('analyzing', running);
      analyze.setAttribute('aria-busy', String(running));
    };
    analyze.disabled = !pr.files.length || pr.runs.some((run) => run.status === 'working');
    analyzing(pr.runs.some((run) => run.status === 'working'));
    if (pr.adapters.length) controls.append(analyze);
    else
      controls.append(
        node(
          'small',
          'pr-warning',
          'Analyze needs Codex, Claude Code or pi (macOS). Install and sign in to a CLI on the service PATH, then restart Mu.',
        ),
      );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (start.disabled) return;
      error.textContent = '';
      start.disabled = true;
      adapter.disabled = true;
      model.disabled = true;
      manual.disabled = true;
      start.textContent = 'Starting agent…';
      const id = model.value === custom ? manual.value.trim() : model.value;
      void post('analyze', { snapshot: pr.snapshot, adapter: adapter.value, model: id || undefined })
        .then(({ id }) => {
          if (version === generation) rerender({ runId: id });
        })
        .catch((e) => {
          start.disabled = false;
          adapter.disabled = false;
          model.disabled = false;
          manual.disabled = false;
          start.textContent = 'Start analysis';
          report(version, e);
        });
    });
    const heading = node('div', 'pr-heading');
    heading.append(
      breadcrumb,
      node('h1', '', pr.title),
      flow(node('small', '', pr.branch + ' → ' + pr.base), stats(pr.additions, pr.deletions)),
    );
    header.append(heading, controls);
    const canvas = node('div', 'pr-canvas');
    const sidebar = node('aside', 'pr-sidebar');
    const fileList = node('div', 'pr-files');
    const search = node('input', 'pr-input');
    search.type = 'search';
    search.placeholder = 'Filter files';
    search.setAttribute('aria-label', 'Filter files');
    fileList.append(search);
    const selection = node('div', 'pr-selection-tools');
    selection.hidden = true;
    const workspace = node('div', 'pr-code');
    const guide = node('div', 'pr-guide');
    guide.tabIndex = -1;
    function reveal(id) {
      tab(guide);
      reader.reveal(id);
    }
    function jump(anchor) {
      tab(canvas);
      select(anchor);
      diff.jump(anchor);
    }
    const panels = new Map();
    function addTab(label, name, panel) {
      const control = button(label, 'pr-tab pr-' + name + '-tab', () => tab(panel));
      panels.set(panel, control);
    }
    const scenes = createScenes({ node, document });
    disposeScenes = scenes.dispose;
    const { diagram, mermaid } = scenes;
    // Context comes first so that a reader who knows nothing of the change starts there.
    const context = current && createContext({ node, button, flow, ask, addTab, diagram, mermaid, document });
    addTab('Guide', 'guide', guide);
    const angles =
      current && createAngles({ pr, node, button, flow, ask, jump, reveal, addTab, document, diagram, mermaid });
    const renderViews = (steps, state) => {
      context?.render(steps, state);
      angles?.render(steps, state);
    };
    addTab('Full diff · ' + pr.files.length + ' files', 'diff', canvas);
    const status = node('small', 'pr-guide-status');
    status.setAttribute('role', 'status');
    const tabs = flow(
      ...panels.values(),
      status,
      button('Ask about PR', 'pr-btn', () => ask(null)),
    );
    tabs.classList.add('pr-tabs');
    tabs.hidden = !current;
    tabs.classList.toggle('sweeping', current?.status === 'working');
    sidebar.append(fileList);
    // The reader's own choice ends the automatic move to the guide.
    let chosen = false;
    function tab(active, { automatic = false } = {}) {
      chosen ||= !automatic;
      selection.hidden = true;
      diff.clear();
      for (const [panel, control] of panels) {
        panel.hidden = panel !== active;
        control.setAttribute('aria-pressed', String(panel === active));
      }
      if (active === guide) reader.track();
      renderViews();
    }
    let target = null;
    const chat = node('section', 'pr-chat');
    chat.hidden = true;
    const quote = node('strong', 'pr-quote');
    const excerpt = node('pre', 'pr-excerpt');
    const messages = node('div', 'pr-messages');
    const question = node('textarea', 'pr-input');
    question.rows = 3;
    question.placeholder = 'Ask about this change…';
    question.setAttribute('aria-label', 'Question');
    const send = node('button', 'button primary', 'Ask');
    send.type = 'submit';
    const askForm = node('form', 'pr-ask');
    askForm.append(quote, excerpt, question, send);
    const dismiss = button('Close', 'pr-btn', () => {
      chat.hidden = true;
    });
    chat.append(
      flow(
        button('Open chat ↗', 'pr-btn', () => openConversation('dm-' + current.id)),
        dismiss,
      ),
      messages,
      askForm,
    );
    function ask(item) {
      target = item?.kind ? item.id : item;
      quote.textContent = item?.kind ? item.title : item ? anchorLabel(pr, item) : 'Entire change';
      const rows = item?.hunk
        ? pr.files[item.file - 1].hunks[item.hunk - 1].lines.filter(
            (line) => !item.side || (line[item.side] >= item.start && line[item.side] <= item.end),
          )
        : [];
      const text = item?.kind
        ? (item.why ?? item.after ?? item.background?.[0] ?? item.stops.map((stop) => stop.verb).join(' → '))
        : rows.map((row) => row.text).join('\n');
      excerpt.textContent = text.length > 1200 ? text.slice(0, 1200) + '…' : text;
      excerpt.hidden = !text;
      chat.hidden = false;
      question.focus();
      messages.scrollTop = messages.scrollHeight;
    }
    syntax = observeSyntax(win, (problem) => report(version, problem));
    const diff = createDiff({ pr, node, button, select, syntax });
    let selected;
    function select(anchor) {
      selected = anchor;
      selection.hidden = false;
      selection.replaceChildren(node('small', '', anchorLabel(pr, anchor)));
      if (current) {
        selection.append(button('Ask about selection', 'pr-btn', () => ask(anchor)));
        if (guide.hidden)
          for (const item of reader.related(anchor)) {
            selection.append(button('Guide · ' + item.title, 'pr-btn', () => reveal(item.id)));
          }
      }
      selection.append(
        button('Dismiss', 'pr-btn', () => {
          selection.hidden = true;
          diff.clear();
        }),
      );
    }
    const fileButtons = pr.outline.map((file) => {
      const b = button('', 'pr-file-link', () => {
        diff.jump({ file: file.file });
        select({ file: file.file });
      });
      b.append(node('strong', '', file.path), stats(file.plus, file.minus));
      fileList.append(b);
      return b;
    });
    search.addEventListener('input', () =>
      fileButtons.forEach((b, i) => {
        b.hidden = !pr.files[i].path.toLowerCase().includes(search.value.toLowerCase());
      }),
    );
    workspace.append(diff.element);
    canvas.append(sidebar, workspace);
    page.append(header, form, tabs, selection, ...panels.keys(), chat);
    const reader =
      current &&
      createGuide({
        guide,
        pr,
        node,
        button,
        flow,
        ask,
        diff,
        status,
        current,
        jump,
        mermaid,
      });
    tab(current ? context.panel : canvas, { automatic: true });
    if (!current) return;
    let after = 0;
    let lastMessage = 0;
    let polling = false;
    let requested = false;
    async function poll() {
      if (version !== generation) return;
      if (polling) {
        requested = true;
        return;
      }
      polling = true;
      win.clearTimeout(timer);
      try {
        const data = await request('/api/pulls/runs/' + current.id + '?after=' + after);
        if (version !== generation) return;
        after += data.steps.length;
        const running =
          data.status === 'working' || pr.runs.some((run) => run.id !== current.id && run.status === 'working');
        analyze.disabled = running;
        analyzing(running);
        tabs.classList.toggle('sweeping', data.status === 'working');
        reader.receive(data);
        renderViews(reader.steps, data.status);
        // A saved analysis without context opens on the guide, unless the reader has already chosen a tab.
        if (!chosen && data.status !== 'working' && !reader.steps.some((s) => s.kind === 'context'))
          tab(guide, { automatic: true });
        if (data.steps.length && !selection.hidden && guide.hidden) {
          const focused = selection.contains(document.activeElement);
          select(selected);
          if (focused) selection.querySelector('button').focus({ preventScroll: true });
        }
        for (const message of data.messages) {
          if (message.id <= lastMessage) continue;
          const bubble = node('div', 'pr-bubble');
          bubble.append(
            node('small', 'pr-kicker', message.from === 'user' ? 'You' : '@' + message.from),
            node('p', '', message.text),
          );
          messages.append(bubble);
          lastMessage = message.id;
          messages.scrollTop = messages.scrollHeight;
        }
        if (data.status === 'working') timer = win.setTimeout(() => void poll(), 850);
      } catch (e) {
        reader.interrupt();
        // The run's state is unknown now and polling has stopped. The server refuses a second analysis of a
        // snapshot that still works, so the button is usable and any refusal shows up as an error.
        analyze.disabled = !pr.files.length;
        analyzing(false);
        tabs.classList.remove('sweeping');
        renderViews(reader.steps, 'error');
        report(version, e);
      } finally {
        polling = false;
        if (requested) {
          requested = false;
          void poll();
        }
      }
    }
    askForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!question.value.trim()) return;
      send.disabled = true;
      question.readOnly = true;
      error.textContent = '';
      void post('runs/' + current.id + '/ask', { target, question: question.value })
        .then((result) => {
          if (version !== generation) return;
          question.value = '';
          if (result.notice) error.textContent = result.notice;
          void poll();
        })
        .catch((e) => report(version, e))
        .finally(() => {
          send.disabled = false;
          question.readOnly = false;
        });
    });
    void poll();
  }
  return { show, hide };
}
