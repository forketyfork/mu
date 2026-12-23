// Makes `public/app.js` runnable in JSDOM, which has no module loader: its import statements are taken out, and the names
// they bind are returned with their values, for the caller to put on the window.

const IMPORT = /^import\s+\{([^}]*)\}\s+from\s+'([^']+)';$/gm;

/**
 * @param {string} source The source of the module to run.
 * @param {URL} base Its address, which its relative imports start from.
 * @param {Record<string, any>} replacements Values for imported names that JSDOM or Node cannot run. A module whose
 *   imported names are all replaced is not loaded.
 */
export async function resolveImports(source, base, replacements = {}) {
  /** @type {Record<string, any>} */
  const bindings = {};
  for (const [, names, specifier] of source.matchAll(IMPORT)) {
    const imported = names
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => name.split(/\s+as\s+/));
    const module = imported.every(([name]) => Object.hasOwn(replacements, name))
      ? {}
      : await import(new URL(specifier, base).href);
    for (const [name, local = name] of imported) {
      if (Object.hasOwn(replacements, name)) bindings[local] = replacements[name];
      else if (name in module) bindings[local] = module[name];
      else throw new Error(`${specifier} does not export ${name}, which the page imports`);
    }
  }
  const script = source.replace(IMPORT, '');
  const unread = /^import\b.*/m.exec(script);
  if (unread) throw new Error(`The page test fixture reads only imports of named exports, not: ${unread[0]}`);
  return { script, bindings };
}
