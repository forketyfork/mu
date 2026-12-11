// A stand-in for a Mu service that stalls. It answers every request with {"ok":true}, announces keep-alive like
// Node's HTTP server, closes a connection that stays idle for IDLE_MS (the real service does after five seconds),
// prints its port, and, when its parent sends a message, blocks its event loop until the file named by GO exists.
// The parent sends a request meanwhile.
//
// It speaks HTTP over a plain socket because Node's server announces its keep-alive timeout in whole seconds, so a
// timeout short enough for a test would tell the client to keep no connection at all.
import { createServer } from 'node:net';
import { existsSync, writeSync } from 'node:fs';

const IDLE_MS = 100;
const BODY = '{"ok":true}';
const RESPONSE = `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${BODY.length}\r\nconnection: keep-alive\r\nkeep-alive: timeout=5\r\n\r\n${BODY}`;
const [go] = process.argv.slice(2);

const server = createServer((socket) => {
  socket.setTimeout(IDLE_MS, () => socket.destroy());
  socket.on('error', () => {});
  let received = '';
  socket.on('data', (chunk) => {
    received += chunk;
    for (let end; (end = received.indexOf('\r\n\r\n')) !== -1; received = received.slice(end + 4))
      socket.write(RESPONSE);
  });
});
server.listen(0, '127.0.0.1', () =>
  writeSync(1, `port ${/** @type {import('node:net').AddressInfo} */ (server.address()).port}\n`),
);
process.on('message', () => {
  writeSync(1, 'stalled\n');
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(go)) Atomics.wait(sleep, 0, 0, 10);
});
process.on('disconnect', () => process.exit(0));
