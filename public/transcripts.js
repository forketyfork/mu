// The transcript viewer shows one harness session per conversation, newest turns first loaded.
// Everything from a transcript is untrusted: tool input and output are plain text, laid out by tools.js as text nodes only,
// and only assistant text is rendered as sanitized markdown.
import { adapterLabels, conversationName, formatBytes, transcriptConversations, transcriptNote } from './model.js';
import { rawInput } from './tools.js';

/**
 * @param {object} options
 * @param {Document} options.document
 * @param {(tag: string, className?: string, text?: any) => any} options.node
 * @param {(path: string, options?: RequestInit) => Promise<any>} options.request Calls the API with the user's credential.
 * @param {() => any} options.getState The workspace as the dashboard holds it.
 * @param {(className: string, text: string) => HTMLElement} options.markdown Renders agent text with references.
 * @param {(id: string, message: string) => void} options.showError
 * @param {typeof import('./tools.js').toolView} options.toolView Lays out a tool call.
 */
export function createTranscripts({ document, node, request, getState, markdown, showError, toolView }) {
  /** @type {(id: string) => any} */
  const $ = (id) => document.getElementById(id);
  let transcript = null;
  const TRANSCRIPT_PAGE = 5;

  function transcriptPath(suffix = '', params = {}) {
    const query = new URLSearchParams({ conversation: transcript.conversationId, ...params });
    return `/api/agents/${encodeURIComponent(transcript.agentId)}/transcript${suffix}?${query}`;
  }

  function formatTime(at) {
    if (!at) return '';
    const date = new Date(at);
    return Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
  }

  function plainText(className, text) {
    return node('pre', `transcript-pre ${className}`.trim(), text);
  }

  function truncation(entry, pre, turnIndex, entryIndex) {
    if (!entry.truncated) return [];
    const more = node('button', 'text-button transcript-more', `Show all ${entry.length.toLocaleString()} characters`);
    more.type = 'button';
    more.addEventListener('click', async () => {
      more.disabled = true;
      try {
        const full = await request(
          transcriptPath('/entry', {
            turn: turnIndex,
            entry: entryIndex,
            ...(entry.ref === undefined ? {} : { ref: entry.ref }),
          }),
        );
        pre.textContent = full.text;
        if (full.truncated)
          more.textContent = `Showing the first ${full.text.length.toLocaleString()} of ${full.length.toLocaleString()} characters`;
        else more.remove();
      } catch (error) {
        showError('transcript-error', `Could not load the full entry: ${error.message}`);
        more.disabled = false;
      }
    });
    return [more];
  }

  function collapsible(className, summary, entry, field, turnIndex, entryIndex, open = false) {
    const details = node('details', className);
    details.open = open;
    details.append(node('summary', '', summary));
    const pre = plainText('', entry[field]);
    details.append(pre, ...truncation(entry, pre, turnIndex, entryIndex));
    return details;
  }

  // Builds a view from tools.js. Every leaf is a text node; a view has no way to set markup or attributes.
  // Only the tags tools.js uses are built, so a view that somehow carries transcript data fails instead of rendering it.
  const VIEW_TAGS = new Set(['pre', 'code', 'span', 'div', 'ul', 'li']);
  function viewElement(view) {
    if (typeof view === 'string') return document.createTextNode(view);
    if (!VIEW_TAGS.has(view.tag) || typeof view.className !== 'string' || !Array.isArray(view.children))
      throw new Error(`A tool view has an unexpected element: ${String(view.tag).slice(0, 40)}`);
    const element = node(view.tag, view.className);
    element.append(...view.children.map(viewElement));
    return element;
  }

  function toolCall(entry, turnIndex, entryIndex) {
    const call = node('div', 'transcript-entry transcript-call');
    call.title = formatTime(entry.at);
    const view = toolView(entry.name, entry.input, { partial: Boolean(entry.truncated) });
    const head = node('div', 'transcript-call-head');
    head.append(node('span', 'transcript-tool-name', entry.name));
    if (view.summary.length) {
      const summary = node('span', 'transcript-tool-summary');
      summary.append(
        ...view.summary.flatMap((part, index) =>
          [index ? document.createTextNode(' ') : null, viewElement(part)].filter(Boolean),
        ),
      );
      head.append(summary);
    }
    call.append(head, ...view.body.map(viewElement));
    if (entry.truncated) {
      call.append(
        node(
          'p',
          'transcript-hint',
          `Showing part of the input: ${entry.length.toLocaleString()} characters in total.`,
        ),
      );
      const more = node('button', 'text-button transcript-more', 'Show the full input');
      more.type = 'button';
      more.addEventListener('click', async () => {
        more.disabled = true;
        try {
          const full = await request(
            transcriptPath('/entry', {
              turn: turnIndex,
              entry: entryIndex,
              ...(entry.ref === undefined ? {} : { ref: entry.ref }),
            }),
          );
          call.replaceWith(toolCall(full, turnIndex, entryIndex));
        } catch (error) {
          showError('transcript-error', `Could not load the full entry: ${error.message}`);
          more.disabled = false;
        }
      });
      call.append(more);
    }
    const raw = node('details', 'transcript-raw');
    raw.append(node('summary', '', 'Raw input'), plainText('', rawInput(view.input)));
    call.append(raw);
    return call;
  }

  function transcriptEntry(entry, turnIndex, entryIndex) {
    const time = formatTime(entry.at);
    if (entry.kind === 'prompt')
      return collapsible('transcript-entry transcript-prompt', 'Prompt', entry, 'text', turnIndex, entryIndex);
    if (entry.kind === 'text') {
      const wrapper = node(
        'div',
        `transcript-entry transcript-text${entry.role === 'user' ? ' transcript-user-text' : ''}`,
      );
      wrapper.title = time;
      wrapper.append(markdown('transcript-markdown', entry.text));
      if (entry.truncated)
        wrapper.append(
          node(
            'p',
            'transcript-hint',
            `Showing the first ${entry.text.length.toLocaleString()} of ${entry.length.toLocaleString()} characters.`,
          ),
        );
      return wrapper;
    }
    if (entry.kind === 'thinking') {
      if (entry.hidden)
        return node(
          'p',
          'transcript-entry transcript-thinking transcript-hint',
          'Thinking · the harness did not record its text',
        );
      return collapsible('transcript-entry transcript-thinking', 'Thinking', entry, 'text', turnIndex, entryIndex);
    }
    if (entry.kind === 'tool_call') return toolCall(entry, turnIndex, entryIndex);
    if (entry.kind === 'tool_result') {
      const size = entry.truncated ? entry.length : entry.text.length;
      return collapsible(
        `transcript-entry transcript-result${entry.isError ? ' error' : ''}`,
        `${entry.isError ? 'Error' : 'Result'}${entry.name ? ` · ${entry.name}` : ''} · ${size.toLocaleString()} characters`,
        entry,
        'text',
        turnIndex,
        entryIndex,
        entry.isError,
      );
    }
    if (entry.kind === 'compaction') {
      const marker = node('div', 'transcript-entry transcript-compaction');
      marker.append(node('span', '', `Context compacted${entry.detail ? ` · ${entry.detail}` : ''}`));
      if (entry.text) marker.append(collapsible('', 'Summary', entry, 'text', turnIndex, entryIndex));
      return marker;
    }
    return node('p', 'transcript-entry transcript-notice', entry.text);
  }

  function transcriptTurn(turn) {
    const section = node('section', 'transcript-turn');
    const heading = node('h3', 'transcript-turn-heading');
    heading.append(
      node(
        'span',
        '',
        turn.index === 0 && turn.messageId === null && turn.entries[0]?.kind !== 'prompt'
          ? 'Before the first prompt'
          : `Turn ${turn.index + 1}`,
      ),
    );
    if (turn.messageId !== null) heading.append(node('span', 'transcript-turn-message', `message #${turn.messageId}`));
    if (turn.at) heading.append(node('span', 'transcript-turn-time', formatTime(turn.at)));
    section.append(heading, ...turn.entries.map((entry, index) => transcriptEntry(entry, turn.index, index)));
    return section;
  }

  // Nothing of one session may stay on screen beside another one or beside an error.
  function clearSession() {
    $('transcript-meta').textContent = '';
    $('transcript-note').textContent = '';
    $('transcript-note').hidden = true;
    $('transcript-earlier').hidden = true;
    $('transcript-turns').replaceChildren();
  }

  async function loadTranscript({ earlier = false } = {}) {
    const loading = transcript;
    showError('transcript-error', '');
    $('transcript-earlier').disabled = true;
    try {
      const params = { limit: TRANSCRIPT_PAGE };
      if (earlier) params.before = transcript.start;
      const page = await request(transcriptPath('', params));
      if (transcript !== loading) return;
      transcript.start = page.start;
      // The service counts masked secrets per page; the note counts them over every page shown.
      transcript.masked = (earlier ? transcript.masked : 0) + page.masked;
      const turns = page.turns.map(transcriptTurn);
      if (earlier) $('transcript-turns').prepend(...turns);
      else $('transcript-turns').replaceChildren(...turns);
      $('transcript-meta').textContent =
        `${adapterLabels[page.adapter] ?? page.adapter} · session ${page.sessionId} · ${page.turnCount} turn${page.turnCount === 1 ? '' : 's'} · ${formatBytes(page.bytes)} · ${page.file}`;
      const note = transcriptNote({ ...page, masked: transcript.masked });
      $('transcript-note').textContent = note;
      $('transcript-note').hidden = !note;
      $('transcript-earlier').hidden = page.start === 0;
      if (!page.turnCount)
        $('transcript-turns').replaceChildren(node('p', 'transcript-hint', 'This session has no turns yet.'));
      // Only the list scrolls: scrollIntoView would also scroll the page behind the dialog.
      const newest = $('transcript-turns').lastElementChild;
      if (!earlier && newest)
        $('transcript-turns').scrollTop +=
          newest.getBoundingClientRect().top - $('transcript-turns').getBoundingClientRect().top;
    } catch (error) {
      if (transcript !== loading) return;
      if (!earlier) clearSession();
      showError('transcript-error', `Could not load the transcript: ${error.message}`);
    } finally {
      $('transcript-earlier').disabled = false;
    }
  }

  function openTranscript(agentId) {
    const state = getState();
    const agent = state.agents.find((item) => item.id === agentId);
    const conversations = transcriptConversations(agent);
    const conversationId = conversations.includes(agent.conversationId) ? agent.conversationId : conversations[0];
    transcript = { agentId, conversationId, start: 0 };
    $('transcript-title').textContent = `Transcript of ${agentId}`;
    clearSession();
    $('transcript-conversation').replaceChildren(
      ...conversations.map((id) => {
        const conversation = state.conversations.find((item) => item.id === id);
        const option = node('option', '', conversation ? conversationName(conversation) : id);
        option.value = id;
        return option;
      }),
    );
    $('transcript-conversation').value = conversationId;
    $('transcript-dialog').showModal();
    void loadTranscript();
  }

  $('close-transcript').addEventListener('click', () => $('transcript-dialog').close());
  // The browser sends this event some time after the dialog closed; by then another transcript can be open in it.
  $('transcript-dialog').addEventListener('close', () => {
    if (!$('transcript-dialog').open) transcript = null;
  });
  $('transcript-reload').addEventListener('click', () => loadTranscript());
  $('transcript-earlier').addEventListener('click', () => loadTranscript({ earlier: true }));
  $('transcript-conversation').addEventListener('change', (event) => {
    transcript = { ...transcript, conversationId: event.target.value, start: 0 };
    clearSession();
    void loadTranscript();
  });

  return { open: openTranscript };
}
