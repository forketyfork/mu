import { FRAME_PAGE, themeTokens } from './visuals-view.js';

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

  function diagram(item) {
    const player = node('iframe', 'pr-scene');
    player.title = item.title;
    player.setAttribute('sandbox', 'allow-scripts');
    player.src = FRAME_PAGE;
    player.addEventListener(
      'load',
      () => {
        // A single line of JSON inside a fixed fence keeps every label inside the scene.
        const body = '~~~scene\n' + JSON.stringify(item.scene) + '\n~~~';
        player.contentWindow.postMessage(
          {
            type: 'render',
            fitScene: true,
            tokens: themeTokens(document.documentElement),
            sections: [{ id: item.id, rev: 1, body }],
          },
          '*',
        );
      },
      { once: true },
    );
    frames.add(player);
    return player;
  }

  function dispose() {
    document.removeEventListener('mu-theme-change', theme);
    for (const frame of frames) frame.remove();
    frames.clear();
  }
  return { diagram, dispose };
}
