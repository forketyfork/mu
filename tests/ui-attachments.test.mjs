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

// Chrome can leave the dashboard's window focused, with the frame still its active element, while it sends the keys to
// the page: the frame changed process after the dashboard focused it. Only focusing the page again makes the next click
// in the dashboard take the keyboard back.
test('the dashboard focuses the page again when its own window gets the focus while the page has the keyboard', async (t) => {
  const dom = new JSDOM('<!doctype html><input id="composer"><div id="chat"></div>', { pretendToBeVisual: true });
  const { window } = dom;
  // The dashboard's focus poll would keep the test running.
  t.after(() => window.close());
  const { document } = window;
  const attachments = createAttachments({ document, window, request: async () => ({ html: '<p>page</p>' }) });
  const figure = attachments.element({ id: 1, from: 'worker', attachment: { title: 'Game', bytes: 10 } });
  document.getElementById('chat').append(figure);
  figure.querySelector('.message-attachment-run').click();
  const frame = figure.querySelector('iframe');
  let pageFocus = 0;
  frame.contentWindow.focus = () => (pageFocus += 1);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  window.dispatchEvent(new window.FocusEvent('focus'));
  await tick();
  assert.equal(pageFocus, 1, 'the page that the user gave the keyboard gets it again');
  assert.equal(figure.querySelector('.message-attachment-shield').hidden, true);

  document.getElementById('composer').focus();
  await tick();
  window.dispatchEvent(new window.FocusEvent('focus'));
  await tick();
  assert.equal(pageFocus, 1, 'a page the user left gets nothing');
});

// What Chrome did on Restart after the page had shown an error page: within the dashboard's call that focuses the frame,
// the dashboard's window got the focus with the body active, and then the frame became active.
test('a page that the user gives the keyboard is not stopped for the focus events of that call', async (t) => {
  const dom = new JSDOM('<!doctype html><input id="composer"><div id="chat"></div>', { pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  // The dashboard's focus poll would keep the test running.
  t.after(() => window.close());
  window.focus = () => {};
  const attachments = createAttachments({ document, window, request: async () => ({ html: '<p>page</p>' }) });
  const figure = attachments.element({ id: 1, from: 'worker', attachment: { title: 'Game', bytes: 10 } });
  document.getElementById('chat').append(figure);
  figure.querySelector('.message-attachment-run').click();
  const frame = figure.querySelector('iframe');
  frame.contentWindow.focus = () => {};
  const focus = frame.focus;
  frame.focus = function () {
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
    window.dispatchEvent(new window.FocusEvent('focus'));
    focus.call(this);
  };

  figure.querySelector('.message-attachment-restart').click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(
    figure.classList.contains('stopped'),
    false,
    figure.querySelector('.message-attachment-error').textContent,
  );
  assert.equal(document.activeElement, frame, 'the page has the keyboard');
  assert.equal(figure.querySelector('.message-attachment-shield').hidden, true);
});
