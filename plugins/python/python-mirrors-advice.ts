/**
 * Hook-fast Mirrors advice syntax for Python (`syntax.mirrorsAdvice`).
 * Pure JavaScript with zero compiler or tree-sitter imports so hooks stay
 * inside their millisecond latency budget.
 */

import type { AdviceListMatch, AdviceOverlayHomes, AdviceUniverse, Home, MirrorAdviceSyntax } from "../../src/plugins/api.ts";

const PY_INIT_EXT = /\/__init__\.py$/;
const PY_EXT = /\.py$/;
const PY_TEST_NAME = /^(?:test_.*\.py|.*_test\.py|conftest\.py)$/;
const QUOTED = /(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g;

const PY_LIST = /([\[({])\s*((?:(["'])(?:\\.|(?!\3)[^\\\n])*\3\s*,\s*){2,}(["'])(?:\\.|(?!\4)[^\\\n])*\4\s*,?)\s*[\])}]/g;
const PY_FROM_OPEN = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s*\((.*)$/;
const PY_FROM_SINGLE = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+(.+)$/;
const PY_IMPORT = /^\s*import\s+([A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?)*)$/;
const PY_RE_COMPILE = /\bre\.compile\(\s*r?(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g;

const TOP_CONSTANT = /^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*(["'])((?:\\.|(?!\2)[^\\\n])*)\2\s*$/;
const TOP_LIST = /^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*(?:frozenset\(|set\()?\s*[\[(\{]([^\])}]*)[\])\}]/;

function canonicalPyFile(file: string): string {
  return file.replace(PY_INIT_EXT, "").replace(PY_EXT, "").replaceAll("/", ".");
}

function stripComments(text: string): string {
  let out = "";
  let quote: string | undefined;
  let triple = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== undefined) {
      if (triple) {
        if (c === quote && text[i + 1] === quote && text[i + 2] === quote) {
          out += quote + quote + quote;
          i += 2;
          quote = undefined;
          triple = false;
        } else {
          out += c;
        }
      } else {
        out += c;
        if (c === "\\" && i + 1 < text.length) out += text[++i]!;
        else if (c === quote || c === "\n") quote = undefined;
      }
      continue;
    }
    if ((c === '"' || c === "'") && text[i + 1] === c && text[i + 2] === c) {
      quote = c;
      triple = true;
      out += c + c + c;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      triple = false;
      out += c;
      continue;
    }
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    out += c;
  }
  return out;
}

function extractPyImports(_file: string, text: string): Set<string> {
  const out = new Set<string>();
  const rawLines = text.split("\n");
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!.split("#")[0]!;
    while (line.trimEnd().endsWith("\\") && i + 1 < rawLines.length) {
      line = line.trimEnd().slice(0, -1) + " " + rawLines[++i]!.split("#")[0]!;
    }
    lines.push(line);
  }
  let openMod: string | undefined;
  const addNames = (mod: string, chunk: string): void => {
    for (const part of chunk.split(",")) {
      const cleaned = part.replace(/[()]/g, "").trim();
      if (cleaned === "" || cleaned === "*") continue;
      const orig = cleaned.split(/\s+as\s+/)[0]!.trim();
      if (/^[A-Za-z_]\w*$/.test(orig)) out.add(`${mod}::${orig}`);
    }
  };
  for (const line of lines) {
    if (openMod !== undefined) {
      const closeAt = line.indexOf(")");
      if (closeAt >= 0) {
        addNames(openMod, line.slice(0, closeAt));
        openMod = undefined;
      } else {
        addNames(openMod, line);
      }
      continue;
    }
    const opened = PY_FROM_OPEN.exec(line);
    if (opened !== null) {
      const mod = opened[1]!;
      const rest = opened[2]!;
      const closeAt = rest.indexOf(")");
      if (closeAt >= 0) addNames(mod, rest.slice(0, closeAt));
      else {
        addNames(mod, rest);
        openMod = mod;
      }
      continue;
    }
    const single = PY_FROM_SINGLE.exec(line);
    if (single !== null) {
      addNames(single[1]!, single[2]!);
      continue;
    }
    const imp = PY_IMPORT.exec(line);
    if (imp !== null) {
      for (const part of imp[1]!.split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]!.trim();
        if (mod !== "") out.add(`${mod}::*`);
      }
    }
  }
  return out;
}

function formatImport(_fromFile: string, home: Home): string {
  const mod = canonicalPyFile(home.file);
  return `from ${mod} import ${home.name}`;
}

export const PYTHON_MIRRORS_ADVICE: MirrorAdviceSyntax = {
  migrationLanguage: "py",
  migrationPathspecs: ["*.py"],
  acceptsFile: (file) => file.endsWith(".py"),
  commentLead: /^\s*#/,
  stripComments,
  extractLists(code: string): AdviceListMatch[] {
    const out: AdviceListMatch[] = [];
    for (const m of code.matchAll(PY_LIST)) {
      const open = m[1]!;
      const raw = m[0]!;
      // Ensure matching delimiters: `[...]`, `(...)`, `{...}`
      const close = raw[raw.length - 1]!;
      if ((open === "[" && close !== "]") || (open === "(" && close !== ")") || (open === "{" && close !== "}")) continue;
      // Skip function call argument tuples like foo("a", "b", "c") unless preceded by set( / frozenset( or assignment/operator.
      const index = m.index ?? 0;
      const before = code.slice(Math.max(0, index - 24), index);
      if (open === "(" && /[A-Za-z0-9_]\s*$/.test(before) && !/\b(?:set|frozenset|tuple|list)\s*$/.test(before)) continue;
      const members = [...m[2]!.matchAll(QUOTED)].map((q) => q[2]!);
      const asSet = open === "{" || /\b(?:frozenset|set)\s*\(\s*$/.test(before);
      out.push({ raw, members, index, asSet });
    }
    return out;
  },
  extractImports: extractPyImports,
  canonicalFile: canonicalPyFile,
  isIndexFile: (file) => PY_INIT_EXT.test(file),
  formatImport,
  formatMigrationImport(arrow) {
    const at = arrow.to.lastIndexOf("::");
    const [mod, sym] = at < 0 ? [arrow.to, ""] : [arrow.to.slice(0, at), arrow.to.slice(at + 2)];
    return sym === "*" || sym === "" ? `import ${mod}` : `from ${mod} import ${sym}`;
  },
  formatUniverseAdvice(u: AdviceUniverse, fromFile: string, writtenSize: number, _importExtension: boolean, across: boolean, missing?: string): string {
    const imp = formatImport(fromFile, { name: u.name, file: u.file, line: u.line, exported: true });
    const missNote = missing === undefined ? "" : ` (missing ${JSON.stringify(missing)})`;
    if (u.kind === "union") {
      const match = missing === undefined ? `these match \`${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} members of \`${u.name}\` in ${u.file}:${u.line}${missNote}.`;
      const how = across ? `Hold it equal by a test or derive with \`typing.get_args(${u.name})\` instead of keeping a hand list.` : `Reuse it: ${imp}, then derive with \`typing.get_args(${u.name})\` instead of keeping a hand list.`;
      return `Hand list: ${match} ${how}`;
    }
    if (u.kind === "enum") {
      const match = missing === undefined ? `these match \`class ${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} members of \`class ${u.name}\` in ${u.file}:${u.line}${missNote}.`;
      const how = across ? `Hold it equal by a test or derive with \`[e.value for e in ${u.name}]\` instead of keeping a hand list.` : `Reuse it: ${imp}, then derive with \`[e.value for e in ${u.name}]\` instead of keeping a hand list.`;
      return `Hand list: ${match} ${how}`;
    }
    const match = missing === undefined ? `these match the keys of \`${u.name}\` in ${u.file}:${u.line}.` : `these match ${writtenSize} of ${u.members.length} keys of \`${u.name}\` in ${u.file}:${u.line}${missNote}.`;
    const how = across ? `Hold it equal by a test or derive with \`list(${u.name}.keys())\` instead of keeping a hand list.` : `Reuse it: ${imp}, then derive with \`list(${u.name}.keys())\` instead of keeping a hand list.`;
    return `Hand list: ${match} ${how}`;
  },
  importedNames(text: string, existing: string): Set<string> {
    const out = new Set<string>();
    for (const src of [text, existing]) {
      for (const entry of extractPyImports("", src)) {
        const at = entry.lastIndexOf("::");
        const sym = at < 0 ? entry : entry.slice(at + 2);
        if (sym !== "*" && sym !== "") out.add(sym);
      }
    }
    return out;
  },
  definedNames(text: string): Set<string> {
    const out = new Set<string>();
    for (const line of text.split("\n")) {
      const m = /^(?:(?:async\s+)?def|class)\s+([A-Za-z_]\w*)\b|^([A-Za-z_]\w*)\s*(?::[^=]+)?=/.exec(line);
      const name = m?.[1] ?? m?.[2];
      if (name !== undefined) out.add(name);
    }
    return out;
  },
  mostlyFacts(text: string): boolean {
    let facts = 0;
    let code = 0;
    for (const line of text.split("\n")) {
      if (/^(?:async\s+)?def\s/.test(line)) code++;
      else if (/^class\s/.test(line)) {
        if (/\((?:[^)]*\b(?:Enum|StrEnum)\b)\)/.test(line)) facts++;
        else code++;
      } else if (/^[A-Za-z_]\w*\s*(?::[^=]+)?=\s*(?:["'\[(\{]|frozenset\(|set\(|Literal\[)/.test(line)) facts++;
    }
    return facts >= 2 && code <= 1;
  },
  sameRole(text: string, at: number, length: number): boolean {
    const start = text.lastIndexOf("\n", at - 1) + 1;
    const end = text.indexOf("\n", at + length);
    const after = text.slice(at + length, end < 0 ? text.length : end);
    const before = text.slice(start, at);
    if (/^\s*:/.test(after)) return false;
    if (/^\s*[A-Z_][A-Z0-9_]*\s*=\s*$/.test(before) && /class\s+\w+\([^)]*Enum\)/.test(text.slice(Math.max(0, at - 400), at))) return false;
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
  extractHomes(file: string, text: string): AdviceOverlayHomes {
    const out: AdviceOverlayHomes = { constants: [], lists: [], rules: [], parsers: [] };
    text.split("\n").forEach((line, i) => {
      const c = TOP_CONSTANT.exec(line);
      if (c !== null && c[3]!.length >= 6 && !/\s/.test(c[3]!) && /[A-Za-z]/.test(c[3]!)) {
        out.constants.push({ value: c[3]!, name: c[1]!, file, line: i + 1, exported: !c[1]!.startsWith("_"), copies: [] });
      }
      const l = TOP_LIST.exec(line);
      if (l !== null) {
        const members = [...l[2]!.matchAll(QUOTED)].map((m) => m[2]!).filter((m) => m.length >= 2);
        const unique = [...new Set(members)];
        const exported = !l[1]!.startsWith("_");
        if (unique.length >= 3 && exported) out.lists.push({ members, name: l[1]!, file, line: i + 1, exported, copies: [] });
      }
    });
    return out;
  },
  extractRegexes(code: string) {
    return [...code.matchAll(PY_RE_COMPILE)].map((m) => ({ pattern: m[2]!, flags: "" }));
  },
  isTestBaseName: (base) => PY_TEST_NAME.test(base),
  fileStem: (base) => (base.endsWith(".py") ? base.slice(0, -3) : undefined),
};
