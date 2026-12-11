// SPDX-License-Identifier: Apache-2.0
/**
 * Find what the CODE of `src/core` names, as distinct from what its comments explain.
 *
 * Read from the syntax tree: identifiers and every kind of string are examined, and a comment
 * is never matched wherever it sits on a line. `// Kaduna: six months` explains a field and
 * stays; a provider code in a lookup table or a company's name in an error message is found.
 * A check that cannot coexist with its own explanation is not usable, and one that greps
 * lines cannot tell a trailing comment from the code before it.
 *
 * Shared by acceptance criterion 9 (jurisdictions and identity schemes, ADR-0023) and the
 * adapter-catalogue suite (vendors, ADR-0024), so the two cannot drift apart in how they read.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

function tsFilesUnder(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(process.cwd(), dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) tsFilesUnder(rel, out);
    else if (entry.name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

/** Every `file:line` under `dir` where an identifier or string matches `pattern`. */
export function namedInCode(pattern: RegExp, dir = 'src/core'): string[] {
  const found: string[] = [];
  for (const file of tsFilesUnder(dir)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(join(process.cwd(), file), 'utf8'),
      ts.ScriptTarget.ES2022,
      true,
    );
    const visit = (node: ts.Node): void => {
      const text =
        ts.isIdentifier(node) ||
        ts.isStringLiteralLike(node) ||
        node.kind === ts.SyntaxKind.TemplateHead ||
        node.kind === ts.SyntaxKind.TemplateMiddle ||
        node.kind === ts.SyntaxKind.TemplateTail
          ? (node as ts.Identifier | ts.LiteralLikeNode).text
          : undefined;
      if (text && pattern.test(text)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push(`${file}:${line}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}
