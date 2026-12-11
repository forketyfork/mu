import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { send } from '../src/cli.mjs';
import { shortTempDir } from './isolation.mjs';
import { until } from './wait.mjs';

const SERVICE = join(import.meta.dirname, 'stalling-service.mjs');

async function stallingService(t) {
  const go = join(await shortTempDir(t, 'stall'), 'go');
  const child = spawn(process.execPath, [SERVICE, go], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const lines = [];
  let buffered = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffered += chunk;
    const parts = buffered.split('\n');
    buffered = parts.pop();
    lines.push(...parts);
  });
  const line = async (prefix) => {
    await until(() => lines.some((text) => text.startsWith(prefix)));
    return lines.find((text) => text.startsWith(prefix));
  };
  const port = Number((await line('port ')).slice('port '.length));
  return {
    url: `http://127.0.0.1:${port}`,
    stall: async () => {
      child.send('stall');
      await line('stalled');
    },
    resume: () => writeFile(go, ''),
  };
}

// A service whose event loop stalls for longer than its keep-alive timeout closes the idle connections first when it
// runs again, before it reads what arrived on them while it stalled. That happens on a machine so busy that the
// service is not scheduled for seconds.
test('a request that reaches a service while it stalls past its keep-alive timeout is still answered', async (t) => {
  const service = await stallingService(t);
  assert.deepEqual(await send(service.url, '/api/state'), { ok: true });
  await service.stall();
  const second = send(service.url, '/api/state');
  // Past the service's keep-alive timeout of 100 ms, so that its timer is due when it runs again.
  await new Promise((resolve) => setTimeout(resolve, 400));
  await service.resume();
  assert.deepEqual(await second, { ok: true });
});
