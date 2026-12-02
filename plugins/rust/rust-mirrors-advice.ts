/**
 * Hook-fast Mirrors advice syntax for Rust (`syntax.mirrorsAdvice`).
 * Pure JavaScript with zero compiler or tree-sitter imports.
 */

import type { AdviceListMatch, AdviceUniverse, Home, MirrorAdviceSyntax } from "../../src/plugins/api.ts";

const RS_EXT = /\.rs$/;
const RS_INDEX = /(?:^|\/)(?:mod|lib|main)\.rs$/;
const QUOTED = /"((?:\\.|[^"\\\n])*)"/g;
const RS_LIST = /(?:vec!\s*|&\s*)?\[\s*((?:"(?:\\.|[^"\\\n])*"\s*,\s*){2,}"(?:\\.|[^"\\\n])*"\s*,?)\s*\]/g;
const RS_USE = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm;

function canonicalRsFile(file: string): string {
  const clean = file.replace(/^src\//, "").replace(/\/mod\.rs$/, "").replace(/(?:^|\/)(?:lib|main)\.rs$/, "").replace(RS_EXT, "");
  return clean === "" ? "crate" : `crate::${clean.replaceAll("/", "::")}`;
}

function stripComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\" && i + 1 < text.length) out += text[++i]!;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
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

function extractRsImports(_file: string, text: string): Set<string> {
  const out = new Set<string>();
  const clean = stripComments(text);
  RS_USE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RS_USE.exec(clean)) !== null) {
    const expr = m[1]!.trim();
    const brace = expr.indexOf("{");
    if (brace >= 0 && expr.endsWith("}")) {
      const prefix = expr.slice(0, brace).replace(/::\s*$/, "").trim();
      const body = expr.slice(brace + 1, -1);
      for (const item of body.split(",")) {
        const cleanItem = item.trim().split(/\s+as\s+/)[0]!.trim();
        if (cleanItem === "" || cleanItem === "*" || cleanItem === "self") continue;
        if (/^[A-Za-z_]\w*$/.test(cleanItem) && prefix !== "") out.add(`${prefix}::${cleanItem}`);
      }
    } else {
      const target = expr.split(/\s+as\s+/)[0]!.trim();
      if (target.includes("::") && !target.endsWith("::*")) out.add(target);
    }
  }
  return out;
}

function formatImport(_fromFile: string, home: Home): string {
  return `use ${canonicalRsFile(home.file)}::${home.name};`;
}

export const RUST_MIRRORS_ADVICE: MirrorAdviceSyntax = {
  migrationLanguage: "rs",
  migrationPathspecs: ["*.rs"],
  commentLead: /^\s*(?:\/\/|\/\*|\*)/,
  stripComments,
  extractLists(code: string): AdviceListMatch[] {
    const out: AdviceListMatch[] = [];
    for (const m of code.matchAll(RS_LIST)) {
      const members = [...m[1]!.matchAll(QUOTED)].map((q) => q[1]!);
      out.push({ raw: m[0]!, members, index: m.index ?? 0, asSet: false });
    }
    return out;
  },
  extractImports: extractRsImports,
  canonicalFile: canonicalRsFile,
  isIndexFile: (file) => RS_INDEX.test(file),
  formatImport,
  formatMigrationImport(arrow) {
    const at = arrow.to.lastIndexOf("::");
    const [mod, sym] = at < 0 ? [arrow.to, ""] : [arrow.to.slice(0, at), arrow.to.slice(at + 2)];
    return sym === "*" || sym === "" ? `use ${mod};` : `use ${mod}::${sym};`;
  },
  formatUniverseAdvice(u: AdviceUniverse, fromFile: string, writtenSize: number, _importExtension: boolean, across: boolean, missing?: string): string {
    const imp = formatImport(fromFile, { name: u.name, file: u.file, line: u.line, exported: true });
    const missNote = missing === undefined ? "" : ` (missing ${JSON.stringify(missing)})`;
    const match = missing === undefined ? `these match \`${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} members of \`${u.name}\` in ${u.file}:${u.line}${missNote}.`;
    const how = across ? `Hold it equal by a test or derive from \`${u.name}\` instead of keeping a hand list.` : `Reuse it: ${imp} and derive from \`${u.name}\` instead of keeping a hand list.`;
    return `Hand list: ${match} ${how}`;
  },
  importedNames(text: string, existing: string): Set<string> {
    const out = new Set<string>();
    for (const src of [text, existing]) {
      for (const entry of extractRsImports("", src)) {
        const at = entry.lastIndexOf("::");
        if (at >= 0) out.add(entry.slice(at + 2));
      }
    }
    return out;
  },
  definedNames(text: string): Set<string> {
    const out = new Set<string>();
    for (const line of text.split("\n")) {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static|fn|async\s+fn|struct|enum|type)\s+([A-Za-z_]\w*)\b/.exec(line);
      if (m?.[1] !== undefined) out.add(m[1]);
    }
    return out;
  },
  sameRole(text: string, at: number, length: number): boolean {
    const end = text.indexOf("\n", at + length);
    const after = text.slice(at + length, end < 0 ? text.length : end);
    if (/^\s*=>/.test(after)) return false;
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
    const open = (lead.match(/\[/g) ?? []).length - (lead.match(/\]/g) ?? []).length;
    if (open > 0 && /^\s*[,\]]/.test(after)) return false;
    return true;
  },
  isTestBaseName: (base) => /^tests\.rs$/.test(base),
  fileStem: (base) => (base.endsWith(".rs") ? base.slice(0, -3) : undefined),
};
