let core = null;
const grammars = new Map();

export function fileLanguage(path, codeLanguage) {
  const file = path.split('/').at(-1).toLowerCase();
  if (/^dockerfile(?:\.|$)/.test(file)) return 'dockerfile';
  const extension = file.slice(file.lastIndexOf('.') + 1);
  switch (extension) {
    case 'cjs':
      return 'javascript';
    case 'mts':
    case 'cts':
      return 'typescript';
    case 'kts':
      return 'kotlin';
    case 'cc':
    case 'cxx':
    case 'hpp':
    case 'hxx':
      return 'cpp';
    case 'h':
      return 'c';
    case 'htm':
      return 'xml';
    case 'jsonl':
      return 'json';
    default:
      return file.includes('.') ? codeLanguage(extension) : null;
  }
}

async function grammar(language) {
  if (!grammars.has(language)) {
    core ??= import('/vendor/highlight/core.js').then((module) => module.default);
    grammars.set(
      language,
      Promise.all([core, import(`/vendor/highlight/${language}.js`)]).then(([hljs, syntax]) => {
        hljs.registerLanguage(language, syntax.default);
        return hljs;
      }),
    );
  }
  return grammars.get(language);
}

// Tokenize each side separately so removed delimiters cannot color the new code.
// Split multiline tokens back across the original rows without replacing gutters.
export function colorRows(block, language, hljs) {
  const doc = block.ownerDocument;
  const rows = Array.from(block.querySelectorAll('.pr-line'));
  function paint(lines, removed) {
    if (!lines.length) return;
    const codes = lines.map((row) => row.querySelector('code'));
    const source = codes.map((code) => code.textContent).join('\n');
    const result = hljs.highlight(source, { language, ignoreIllegals: true });
    if (result.errorRaised) throw result.errorRaised;
    // Only copy text and token classes from the inert, escaped output into the dashboard.
    const template = doc.createElement('template');
    template.innerHTML = result.value;
    if (template.content.textContent !== source) throw new Error('Highlighted text differs from the source');
    const fragments = codes.map(() => doc.createDocumentFragment());
    const walker = doc.createTreeWalker(template.content, doc.defaultView.NodeFilter.SHOW_TEXT);
    let index = 0;
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      const token = part.parentElement?.className;
      const pieces = part.textContent.split('\n');
      for (const [i, text] of pieces.entries()) {
        if (i) index++;
        if (!text) continue;
        if (!token) fragments[index].append(text);
        else {
          const span = doc.createElement('span');
          span.className = token;
          span.textContent = text;
          fragments[index].append(span);
        }
      }
    }
    codes.forEach((code, i) => {
      if (removed && !lines[i].classList.contains('pr-delete')) return;
      code.replaceChildren(fragments[i]);
      code.dataset.language = language;
    });
  }
  paint(
    rows.filter((row) => !row.classList.contains('pr-delete')),
    false,
  );
  if (rows.some((row) => row.classList.contains('pr-delete')))
    paint(
      rows.filter((row) => !row.classList.contains('pr-add')),
      true,
    );
}

async function colorBlock(block, path) {
  const { codeLanguage } = await import('/visual/format.js');
  const language = fileLanguage(path, codeLanguage);
  if (!language) return;
  const hljs = await grammar(language);
  if (block.isConnected) colorRows(block, language, hljs);
}

// A full diff can contain thousands of hunks. Load a grammar only when a
// corresponding hunk or guide excerpt is visible.
export function watchSyntax(win, report) {
  const paths = new WeakMap();
  const observer = new win.IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting && target.isConnected) continue;
      observer.unobserve(target);
      if (!isIntersecting) continue;
      const path = paths.get(target);
      void colorBlock(target, path).catch((error) =>
        report(new Error('Cannot highlight ' + path + ': ' + error.message)),
      );
    }
  });
  return {
    watch(block, path) {
      paths.set(block, path);
      observer.observe(block);
    },
    disconnect() {
      observer.disconnect();
    },
  };
}
