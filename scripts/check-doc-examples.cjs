// SPDX-License-Identifier: Apache-2.0
/**
 * Type-checks the TypeScript examples in the SDK's documentation against the SDK itself.
 *
 * The SDK readme is the package's page on npm, and for most integrators it is the only
 * documentation they read. Its examples were written by hand and nothing compiled them, so
 * they drifted: a consent grant missing three required fields, an issuance result with a
 * status the example did not handle, a table that said a guarded read was open. Each was a
 * mistake a compiler finds in a second.
 *
 * Every ```ts block in the files below is compiled, with `@openresidency/sdk` resolved to
 * `sdk/src/index.ts`, so an example can only show a call the client really has, with the
 * fields the server really requires.
 *
 * A block that imports from the SDK is compiled as written. A block that does not is given
 * a client named `jurisdiction` to call. Anything else a block needs is declared in an HTML
 * comment directly above it, which a reader never sees:
 *
 *   <!-- example-given: declare const presentedJwt: string; -->
 *
 * It also checks that the method reference in docs/SDK.md lists every method the client has,
 * and no method it does not.
 *
 * Usage: node scripts/check-doc-examples.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const FILES = ['sdk/README.md', 'docs/SDK.md', 'docs/FIRST-RESIDENCY.md'];
const OUT = path.join(ROOT, 'dist-core', 'doc-examples');
/** Where the client's methods are listed by area. */
const METHOD_REFERENCE = 'docs/SDK.md';

const PRELUDE_IMPORT = "import { OpenResidencyClient } from '@openresidency/sdk';\n";
const PRELUDE_CLIENT = 'declare const jurisdiction: OpenResidencyClient;\n';

/** Every ```ts block in a markdown file, with the line it starts on and any `given`. */
function blocksOf(file) {
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^```ts\s*$/.test(lines[i])) continue;
    const start = i + 1;
    let end = start;
    while (end < lines.length && !/^```\s*$/.test(lines[end])) end++;

    // An `example-given` comment counts only when it sits directly above the block.
    let given = '';
    let j = i - 1;
    while (j >= 0 && lines[j].trim() === '') j--;
    const m = j >= 0 && /^<!--\s*example-given:\s*(.*?)\s*-->$/.exec(lines[j].trim());
    if (m) given = m[1] + '\n';

    blocks.push({ file, line: start + 1, code: lines.slice(start, end).join('\n'), given });
    i = end;
  }
  return blocks;
}

function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  const blocks = FILES.flatMap(blocksOf);
  const sources = new Map();
  blocks.forEach((b, n) => {
    // A block that builds its own client is complete as written. One that only uses
    // `jurisdiction` is given it, and the import when it has none of its own.
    const importsClient = /import\s*\{[^}]*\bOpenResidencyClient\b[^}]*\}\s*from\s+['"]@openresidency\/sdk['"]/.test(b.code);
    const declaresClient = /\bconst\s+jurisdiction\b/.test(b.code);
    const head =
      (importsClient ? '' : PRELUDE_IMPORT) + (declaresClient ? '' : PRELUDE_CLIENT) + b.given;
    const name = path.join(OUT, `example-${String(n + 1).padStart(2, '0')}.ts`);
    // `export {}` makes each file a module, so top-level await is legal and two examples
    // may both declare `const jurisdiction`.
    fs.writeFileSync(name, `${head}${b.code}\nexport {};\n`);
    sources.set(name, { ...b, offset: head.split('\n').length - 1 });
  });

  const program = ts.createProgram([...sources.keys()], {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: ['node'],
    typeRoots: [path.join(ROOT, 'node_modules', '@types')],
    skipLibCheck: true,
    paths: { '@openresidency/sdk': [path.join(ROOT, 'sdk', 'src', 'index.ts')] },
  });

  let problems = 0;
  for (const d of ts.getPreEmitDiagnostics(program)) {
    const src = d.file && sources.get(path.normalize(d.file.fileName));
    const text = ts.flattenDiagnosticMessageText(d.messageText, '\n      ');
    if (!src) {
      // A diagnostic inside the SDK itself, or a global one. Still a failure: the examples
      // cannot be trusted while it stands.
      const where = d.file ? path.relative(ROOT, d.file.fileName) : 'compiler';
      console.log(`  ✗ ${where}: ${text}`);
    } else {
      const { line } = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
      const inBlock = line - src.offset;
      const at = inBlock < 0 ? `${src.file}:${src.line} (in its example-given)` : `${src.file}:${src.line + inBlock}`;
      console.log(`  ✗ ${at}: ${text}`);
    }
    problems++;
  }

  // The method reference has to name every method the client has, and only those. It was
  // eighteen methods short when this check was written, and nobody had noticed.
  const client = fs.readFileSync(path.join(ROOT, 'sdk', 'src', 'index.ts'), 'utf8');
  const internal = new Set(['constructor', 'request', 'send', 'headers']);
  const methods = new Set(
    [...client.matchAll(/\n  (?:async )?([a-zA-Z0-9]+)(?:<[^>]*>)?\([^)]*\)[^{]*\{/g)]
      .map((m) => m[1])
      .filter((name) => !internal.has(name)),
  );
  const reference = fs.readFileSync(path.join(ROOT, METHOD_REFERENCE), 'utf8');
  const start = reference.indexOf('### Methods');
  const table = start < 0 ? '' : reference.slice(start);
  const listed = new Set([...table.matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)].map((m) => m[1]));
  for (const name of methods) {
    if (!listed.has(name)) {
      console.log(`  ✗ ${METHOD_REFERENCE}: the client has \`${name}\`, and the method reference does not list it.`);
      problems++;
    }
  }
  // Only the table's own rows are checked for names the client lacks; the prose after the
  // table mentions `request`, which is deliberately not a row.
  const rows = table.split('\n').filter((l) => l.startsWith('|'));
  for (const row of rows) {
    for (const m of row.matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)) {
      if (!methods.has(m[1])) {
        console.log(`  ✗ ${METHOD_REFERENCE}: lists \`${m[1]}\`, which the client does not have.`);
        problems++;
      }
    }
  }

  const perFile = FILES.map((f) => `${blocks.filter((b) => b.file === f).length} in ${f}`).join(', ');
  if (problems > 0) {
    console.log(`\nFAIL: ${problems} problem(s) in the documentation's TypeScript examples (${perFile}).`);
    process.exit(1);
  }
  if (blocks.length === 0) {
    console.log('FAIL: no ```ts examples were found, so nothing was checked.');
    process.exit(1);
  }
  console.log(`OK: ${blocks.length} TypeScript examples compile against the SDK (${perFile}).`);
  console.log(`OK: the method reference in ${METHOD_REFERENCE} lists all ${methods.size} of the client's methods.`);
}

main();
