/**
 * Hook-fast Mirrors advice syntax for Go (`syntax.mirrorsAdvice`).
 * Pure JavaScript with zero compiler or tree-sitter imports.
 */

import { posix } from "node:path";
import type { AdviceListMatch, AdviceUniverse, Home, MirrorAdviceSyntax } from "../../src/plugins/api.ts";

const GO_TEST_NAME = /_test\.go$/;
const QUOTED = /"((?:\\.|[^"\\\n])*)"/g;
const GO_LIST = /(?:\[\s*(?:\.\.\.)?\s*\]string)\s*\{\s*((?:"(?:\\.|[^"\\\n])*"\s*,\s*){2,}"(?:\\.|[^"\\\n])*"\s*,?)\s*\}/g;
const GO_IMPORT_SINGLE = /^\s*import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/gm;
const GO_IMPORT_BLOCK = /\bimport\s*\(([\s\S]*?)\)/g;

function canonicalGoFile(file: string): string {
  const dir = posix.dirname(file);
  return dir === "." ? "" : dir;
}

function stripComments(text: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== undefined) {
      out += c;
      if (quote === '"' && c === "\\" && i + 1 < text.length) out += text[++i]!;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const body = text.slice(i, end < 0 ? text.length : end + 2);
      out += body.replace(/[^\n]/g, " ");
      i += body.length - 1;
      continue;
    }
    out += c;
  }
  return out;
}

function extractGoImports(_file: string, text: string): Set<string> {
  const out = new Set<string>();
  const clean = stripComments(text);
  GO_IMPORT_SINGLE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GO_IMPORT_SINGLE.exec(clean)) !== null) out.add(`${m[1]!}::*`);
  GO_IMPORT_BLOCK.lastIndex = 0;
  while ((m = GO_IMPORT_BLOCK.exec(clean)) !== null) {
    for (const q of m[1]!.matchAll(/"([^"]+)"/g)) out.add(`${q[1]!}::*`);
  }
  return out;
}

function formatImport(_fromFile: string, home: Home): string {
  const pkg = canonicalGoFile(home.file);
  return pkg === "" ? `reference ${home.name}` : `import "${pkg}" (${home.name})`;
}

export const GO_MIRRORS_ADVICE: MirrorAdviceSyntax = {
  migrationLanguage: "go",
  migrationPathspecs: ["*.go"],
  commentLead: /^\s*(?:\/\/|\/\*|\*)/,
  stripComments,
  extractLists(code: string): AdviceListMatch[] {
    const out: AdviceListMatch[] = [];
    for (const m of code.matchAll(GO_LIST)) {
      const members = [...m[1]!.matchAll(QUOTED)].map((q) => q[1]!);
      out.push({ raw: m[0]!, members, index: m.index ?? 0, asSet: false });
    }
    return out;
  },
  extractImports: extractGoImports,
  canonicalFile: canonicalGoFile,
  formatImport,
  formatMigrationImport(arrow) {
    const at = arrow.to.lastIndexOf("::");
    const mod = at < 0 ? arrow.to : arrow.to.slice(0, at);
    return `import "${mod}"`;
  },
  formatUniverseAdvice(u: AdviceUniverse, fromFile: string, writtenSize: number, _importExtension: boolean, across: boolean, missing?: string): string {
    const imp = formatImport(fromFile, { name: u.name, file: u.file, line: u.line, exported: true });
    const missNote = missing === undefined ? "" : ` (missing ${JSON.stringify(missing)})`;
    const match = missing === undefined ? `these match the keys of \`${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} keys of \`${u.name}\` in ${u.file}:${u.line}${missNote}.`;
    const how = across ? `Hold it equal by a test or derive from \`${u.name}\` instead of keeping a hand list.` : `Reuse it (${imp}) and derive from \`${u.name}\` instead of keeping a hand list.`;
    return `Hand list: ${match} ${how}`;
  },
  importedNames(text: string, existing: string): Set<string> {
    const out = new Set<string>();
    for (const src of [text, existing]) {
      for (const entry of extractGoImports("", src)) {
        const at = entry.lastIndexOf("::");
        const mod = at < 0 ? entry : entry.slice(0, at);
        out.add(posix.basename(mod));
      }
    }
    return out;
  },
  definedNames(text: string): Set<string> {
    const out = new Set<string>();
    for (const line of text.split("\n")) {
      const m = /^(?:const|var|func|type)\s+([A-Za-z_]\w*)\b/.exec(line);
      if (m?.[1] !== undefined) out.add(m[1]);
    }
    return out;
  },
  sameRole(text: string, at: number, length: number): boolean {
    const end = text.indexOf("\n", at + length);
    const after = text.slice(at + length, end < 0 ? text.length : end);
    if (/^\s*:/.test(after)) return false;
    let statement = at;
    while (statement > 0) {
      const nl = text.lastIndexOf("\n", statement - 1);
      if (nl < 0 || /\S/.test(text[nl + 1] ?? "")) {
        statement = nl + 1;
        break;
      }
      statement = nl;
    }
    const lead = text.slice(statement, at);
    const open = (lead.match(/\{/g) ?? []).length - (lead.match(/\}/g) ?? []).length;
    if (open > 0 && /^\s*[,}]/.test(after)) return false;
    return true;
  },
  isTestBaseName: (base) => GO_TEST_NAME.test(base),
  fileStem: (base) => (base.endsWith(".go") ? base.slice(0, -3) : undefined),
};
