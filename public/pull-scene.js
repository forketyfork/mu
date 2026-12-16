import { FRAME_PAGE, themeTokens } from './visuals-view.js';

const MAX_DIAGRAM_HEIGHT = 1200;

// Each scene plays in its own opaque frame. One owner keeps their theme in step and removes them together.
export function createScenes({ node, document }) {
  const frames = new Set();
  function theme() {
    for (const frame of frames) {
      if (frame.isConnected)
        frame.contentWindow?.postMessage({ type: 'theme', tokens: themeTokens(document.documentElement) }, '*');
      else frames.delete(frame);
    }
  }
  document.addEventListener('mu-theme-change', theme);

  // The page tells how tall its diagram is, because only the page knows when Mermaid has drawn it.
  function resize(event) {
    const { data } = event;
    if (data?.type !== 'height' || !Number.isFinite(data.height) || data.height <= 0) return;
    for (const frame of frames)
      if (frame.contentWindow === event.source && frame.classList.contains('pr-diagram'))
        frame.style.height = Math.min(Math.ceil(data.height), MAX_DIAGRAM_HEIGHT) + 'px';
  }
  document.defaultView.addEventListener('message', resize);

  // The frame draws a Markdown body of one rich block. A single fixed fence keeps every label inside the block.
  function frame(title, className, id, body, options) {
    const player = node('iframe', className);
    player.title = title;
    player.setAttribute('sandbox', 'allow-scripts');
    player.src = FRAME_PAGE;
    // A moved frame loads again, so every load draws.
    player.addEventListener('load', () => {
      player.contentWindow.postMessage(
        {
          type: 'render',
          ...options,
          tokens: themeTokens(document.documentElement),
          sections: [{ id, rev: 1, body }],
        },
        '*',
      );
    });
    frames.add(player);
    return player;
  }

  function diagram(item) {
    const body = '~~~scene\n' + JSON.stringify(item.scene) + '\n~~~';
    return frame(item.title, 'pr-scene', item.id, body, { fitScene: true });
  }

  // A Mermaid diagram inside a sentence of the analysis; it takes the height that its picture needs.
  function mermaid(source, title) {
    return frame(title, 'pr-diagram', 'diagram', '~~~mermaid\n' + source + '\n~~~', { fitDiagram: true });
  }

  function dispose() {
    document.removeEventListener('mu-theme-change', theme);
    document.defaultView.removeEventListener('message', resize);
    for (const frame of frames) frame.remove();
    frames.clear();
  }
  return { diagram, mermaid, dispose };
}
