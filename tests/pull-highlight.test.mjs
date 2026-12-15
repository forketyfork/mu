import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import { codeLanguage, CODE_LANGUAGES } from '../src/visual-format.mjs';
import { colorRows, fileLanguage } from '../public/pull-highlight.js';

test('paths resolve only to supported local grammars, including common aliases', () => {
  for (const [path, expected] of [
    ['src/example.tsx', 'typescript'],
    ['src/example.d.MTS', 'typescript'],
    ['main.CJS', 'javascript'],
    ['build.gradle.kts', 'kotlin'],
    ['docker/Dockerfile.dev', 'dockerfile'],
    ['Dockerfile', 'dockerfile'],
    ['template.html', 'xml'],
    ['src/header.hpp', 'cpp'],
    ['project.yml', 'yaml'],
    ['script.sh', 'bash'],
    ['docs/README', null],
    ['../core', null],
    ['untrusted.constructor', null],
    ['a.js/file.txt', null],
  ]) {
    const language = fileLanguage(path, codeLanguage);
    assert.equal(language, expected, path);
    if (language) assert.ok(CODE_LANGUAGES.includes(language));
  }
});

test('diff token spans preserve multiline text and do not leak deleted comment syntax into additions', (t) => {
  const { window } = new JSDOM();
  t.after(() => window.close());
  hljs.registerLanguage('javascript', javascript);
  const doc = window.document;
  const block = doc.createElement('section');
  const cells = [];
  for (const [kind, source] of [
    ['context', 'let before = 1'],
    ['delete', '/* old'],
    ['add', 'const next = "<img src=x>"'],
    ['delete', 'continued */'],
    ['add', '/* new'],
    ['add', ''],
    ['add', 'continued */'],
    ['context', 'let after = 2'],
  ]) {
    const row = doc.createElement('div');
    row.className = 'pr-line pr-' + kind;
    const code = doc.createElement('code');
    code.textContent = source;
    cells.push(code);
    row.append(code);
    block.append(row);
  }
  const original = cells.map((c) => c.textContent);
  colorRows(block, 'javascript', hljs);
  assert.deepEqual(
    cells.map((c) => c.textContent),
    original,
  );
  assert.equal(block.querySelector('img'), null);
  assert.equal(cells[2].querySelector('.hljs-keyword').textContent, 'const');
  assert.equal(cells[2].querySelector('.hljs-string').textContent, '"<img src=x>"');
  for (const i of [1, 3, 4, 6]) assert.ok(cells[i].querySelector('.hljs-comment'));
  assert.equal(cells[7].querySelector('.hljs-keyword').textContent, 'let');
});
