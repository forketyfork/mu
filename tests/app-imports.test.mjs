import test from 'node:test';
import assert from 'node:assert/strict';
import { groupBrag, periodLabel } from '../public/brag.js';
import { resolveImports } from './app-imports.mjs';

const app = new URL('../public/app.js', import.meta.url);

test('the imports of a page script are taken out and resolved from its own statements', async () => {
  const { script, bindings } = await resolveImports(
    "import {\n  groupBrag,\n  periodLabel as label,\n} from './brag.js';\nconsole.log(groupBrag, label);\n",
    app,
  );
  assert.deepEqual(bindings, { groupBrag, label: periodLabel });
  assert.equal(script.trim(), 'console.log(groupBrag, label);');
});

test('a replaced name keeps its replacement, and a module that is replaced completely is not loaded', async () => {
  const replacement = () => {};
  const { bindings } = await resolveImports(
    "import { a } from '/not-there.js';\nimport { groupBrag, periodLabel } from './brag.js';\n",
    app,
    { a: replacement, periodLabel: replacement },
  );
  assert.deepEqual(bindings, { a: replacement, groupBrag, periodLabel: replacement });
});

test('a name that the module does not export fails with the module and the name', async () => {
  await assert.rejects(resolveImports("import { groupBrag, groupBrags } from './brag.js';\n", app), {
    message: './brag.js does not export groupBrags, which the page imports',
  });
});

test('an import that is not of named exports fails instead of staying in the script', async () => {
  for (const statement of [
    "import * as brag from './brag.js';",
    "import brag from './brag.js';",
    "import './brag.js';",
  ])
    await assert.rejects(resolveImports(`${statement}\n`, app), (/** @type {Error} */ error) =>
      error.message.endsWith(`not: ${statement}`),
    );
});
