import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createAttachments } from '../public/attachments.js';

test('the dashboard takes the keyboard from the frame of a page when the user moves to another element', async () => {
  const dom = new JSDOM('<!doctype html><input id="composer"><div id="chat"></div>', { pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  let windowFocus = 0;
  window.focus = () => (windowFocus += 1);
  const attachments = createAttachments({ document, window, request: async () => ({ html: '<p>page</p>' }) });
  const figure = attachments.element({
    id: 1,
    from: 'worker',
    attachment: { title: 'Game', bytes: 10 },
  });
  document.getElementById('chat').append(figure);
  figure.querySelector('.message-attachment-run').click();
  const frame = figure.querySelector('iframe');
  assert.equal(document.activeElement, frame, 'Run gives the page the keyboard');
  assert.equal(figure.querySelector('.message-attachment-shield').hidden, true);

  document.getElementById('composer').focus();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(figure.querySelector('.message-attachment-shield').hidden, false, 'the shield is back over the page');
  assert.equal(windowFocus, 1, 'the dashboard focuses its own window, so the page keeps no keys');
  window.close();
});
