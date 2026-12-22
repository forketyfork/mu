import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonLines, readLines } from './lines.mjs';
import { shortTempDir } from './isolation.mjs';

// Appends the bytes it gets as hex on stdin, one part per line, and answers each part once it is in the file.
const WRITER = `const { appendFileSync } = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', (hex) => {
  appendFileSync(process.argv[1], Buffer.from(hex, 'hex'));
  console.log('written');
});`;

test('a record that another process has only partly written is left out until its line is complete', async (t) => {
  const file = join(await shortTempDir(t, 'lines'), 'runs.jsonl');
  assert.deepEqual(await readJsonLines(file), [], 'nothing is recorded before the first write');
  const writer = spawn(process.execPath, ['-e', WRITER, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => writer.kill('SIGKILL'));
  const append = async (bytes) => {
    const written = once(writer.stdout, 'data');
    writer.stdin.write(`${bytes.toString('hex')}\n`);
    await written;
  };
  const first = { prompt: 'first' };
  const second = { prompt: 'Grüße' };
  const line = Buffer.from(`${JSON.stringify(second)}\n`);
  const insideCharacter = line.indexOf('ü') + 1;

  await append(Buffer.from(`${JSON.stringify(first)}\n`));
  await append(line.subarray(0, insideCharacter));
  assert.deepEqual(await readJsonLines(file), [first]);
  await append(line.subarray(insideCharacter, -1));
  assert.deepEqual(await readJsonLines(file), [first], 'the newline is still missing');
  await append(line.subarray(-1));
  assert.deepEqual(await readJsonLines(file), [first, second]);
});

test('a complete line that is corrupt fails the read, wherever it is', async (t) => {
  const file = join(await shortTempDir(t, 'lines'), 'runs.jsonl');
  for (const text of ['{"id":1}\n{"id":\n', '{"id":\n{"id":2}\n', '{"id":1}\n\n{"id":2}\n']) {
    await writeFile(file, text);
    await assert.rejects(readJsonLines(file), SyntaxError, JSON.stringify(text));
  }
});

test('only a missing file reads as no lines', async (t) => {
  const directory = await shortTempDir(t, 'lines');
  assert.deepEqual(await readLines(join(directory, 'missing')), []);
  await assert.rejects(readLines(directory), { code: 'EISDIR' });
});
