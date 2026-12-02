/**
 * Off-loop Mirrors extractor for Python (`syntax.mirrors`).
 * Pure JavaScript scanner (fast on multi-thousand-file Python monorepos,
 * zero external dependencies when ejected) extracting lists, sets, tuples,
 * dict keys, named constants, compiled regexes, Literal/Enum/dict universes,
 * imports, differs-on-purpose comments, and bounded stdlib side-effect motifs.
 */

import { posix } from "node:path";
import {
  DIFFERS,
  regexAlternations,
  regexWords,
  wordsIn,
  type AdviceUniverse,
  type FileMirrorFacts,
  type FunctionEffects,
  type MirrorExtractor,
  type MirrorFileInput,
  type MirrorModuleImport,
  type MirrorSetCandidate,
  type ValueSite,
} from "../../src/plugins/api.ts";
import { PYTHON_MIRRORS_ADVICE } from "./python-mirrors-advice.ts";

const PY_EFFECT_MODS = new Set([
  "os", "pathlib", "subprocess", "shutil", "tempfile", "sqlite3",
  "json", "hashlib", "requests", "httpx", "urllib", "socket", "threading", "asyncio", "fcntl",
]);

const QUOTED = /(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const PY_TOP_CONST = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?:r?(["'])((?:\\.|(?!\2)[^\\\n])*)\2)\s*$/;
const PY_RE_COMPILE = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*re\.compile\(\s*r?(["'])((?:\\.|(?!\2)[^\\\n])*)\2/;
const PY_LITERAL_TYPE = /^([A-Za-z_]\w*)\s*(?::\s*TypeAlias\s*)?=\s*Literal\[([^\]]+)\]/;
const PY_ENUM_CLASS = /^class\s+([A-Za-z_]\w*)\s*\(([^)]*\b(?:StrEnum|Enum)\b[^)]*)\)\s*:/;
const PY_DEF = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Find matching closing delimiter starting at `openIdx` (skipping quotes). */
function findMatching(code: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = openIdx; i < code.length; i++) {
    const c = code[i]!;
    if (quote !== undefined) {
      if (c === "\\") i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function resolvePyImport(tracked: ReadonlySet<string>, from: string, spec: string): string | undefined {
  let base: string;
  if (spec.startsWith(".")) {
    let dots = 0;
    while (spec[dots] === ".") dots++;
    const rest = spec.slice(dots).replaceAll(".", "/");
    let dir = posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
    base = dir === "." ? rest : rest === "" ? dir : posix.normalize(posix.join(dir, rest));
  } else {
    base = spec.replaceAll(".", "/");
  }
  for (const c of [`${base}.py`, `${base}/__init__.py`]) {
    if (tracked.has(c)) return c;
  }
  return undefined;
}

function extractPythonEffects(file: string, code: string, imports: readonly MirrorModuleImport[]): FunctionEffects[] {
  const localToExt = new Map<string, string>();
  for (const imp of imports) {
    const top = imp.spec.split(".")[0] ?? "";
    if (!PY_EFFECT_MODS.has(top)) continue;
    if (imp.names.length === 0) {
      localToExt.set(imp.spec.split(".").pop()!, `py:${imp.spec}::*`);
    } else {
      for (const n of imp.names) localToExt.set(n, `py:${imp.spec}::${n}`);
    }
  }
  if (localToExt.size === 0) return [];
  const lines = code.split("\n");
  const out: FunctionEffects[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = PY_DEF.exec(lines[i]!);
    if (m === null) continue;
    const indent = m[1]!.length;
    const fn = m[2]!;
    const exported = indent === 0 && !fn.startsWith("_");
    let end = i + 1;
    while (end < lines.length) {
      const l = lines[end]!;
      if (l.trim() !== "" && l.search(/\S/) <= indent) break;
      end++;
    }
    const body = lines.slice(i + 1, end).join("\n");
    const prims = new Set<string>();
    for (const call of body.matchAll(/\b([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?\s*\(/g)) {
      const first = call[1]!;
      const second = call[2];
      const ext = localToExt.get(first);
      if (ext === undefined) continue;
      if (ext.endsWith("::*") && second !== undefined) {
        prims.add(`${ext.slice(0, -1)}${second}`);
      } else if (!ext.endsWith("::*")) {
        prims.add(ext);
      }
    }
    if (prims.size >= 2 && prims.size <= 12) {
      out.push({ file, fn, line: i + 1, exported, primitives: [...prims].sort() });
    }
  }
  return out;
}

function extract({ file, text, isTest }: MirrorFileInput): FileMirrorFacts {
  const sets: MirrorSetCandidate[] = [];
  const values: { value: string; site: ValueSite }[] = [];
  const typed: string[] = [];
  const imports: MirrorModuleImport[] = [];
  const declarations: { line: number; home: string; why: string }[] = [];
  const universes: AdviceUniverse[] = [];
  const identifiers: string[] = [];
  const strings: string[] = [];

  const code = PYTHON_MIRRORS_ADVICE.stripComments(text);

  // Extract imports (including relative imports for intra-project resolution).
  const bySpec = new Map<string, Set<string>>();
  for (const entry of PYTHON_MIRRORS_ADVICE.extractImports(file, text)) {
    const at = entry.lastIndexOf("::");
    const spec = at < 0 ? entry : entry.slice(0, at);
    const sym = at < 0 ? "*" : entry.slice(at + 2);
    let set = bySpec.get(spec);
    if (set === undefined) {
      set = new Set();
      bySpec.set(spec, set);
    }
    if (sym !== "*") set.add(sym);
  }
  for (const m of code.matchAll(/^\s*from\s+(\.+[A-Za-z0-9_.]*)\s+import\s+([^\n]+)/gm)) {
    const spec = m[1]!;
    let set = bySpec.get(spec);
    if (set === undefined) {
      set = new Set();
      bySpec.set(spec, set);
    }
    for (const part of m[2]!.replace(/[()]/g, "").split(",")) {
      const orig = part.trim().split(/\s+as\s+/)[0]!.trim();
      if (/^[A-Za-z_]\w*$/.test(orig)) set.add(orig);
    }
  }
  for (const [spec, names] of bySpec) {
    imports.push({ spec, typeOnly: false, names: [...names] });
  }

  if (isTest) {
    return { sets, values, imports };
  }

  // Differs-on-purpose comments (`# differs on purpose from <home>: <why>`).
  const rawLines = text.split("\n");
  rawLines.forEach((l, i) => {
    const m = DIFFERS.exec(l);
    if (m !== null) declarations.push({ line: i + 1, home: m[1]!, why: m[2]!.trim() });
  });

  // Background tokens for rarity.
  for (const m of code.matchAll(/\b[A-Za-z_]\w*\b/g)) identifiers.push(m[0]!);
  for (const m of code.matchAll(QUOTED)) strings.push(m[2]!);

  const codeLines = code.split("\n");
  const handledLines = new Set<number>();

  // Top-level Literal unions, StrEnum classes, constants, compiled regexes, and top-level lists/sets/dicts.
  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i]!;
    const lineNo = i + 1;

    // `Name = Literal["a", "b", "c"]`
    const lit = PY_LITERAL_TYPE.exec(line);
    if (lit !== null) {
      const name = lit[1]!;
      const members = [...lit[2]!.matchAll(QUOTED)].map((m) => m[2]!);
      const unique = [...new Set(members)];
      for (const m of unique) typed.push(m);
      if (unique.length >= 2) {
        sets.push({ line: lineNo, name, form: "union", members: unique, origin: `${file}:lit:${lineNo}`, checked: false });
      }
      if (!name.startsWith("_") && unique.length >= 3 && unique.length <= 40) {
        universes.push({ kind: "union", name, file, line: lineNo, members: unique });
      }
      handledLines.add(lineNo);
      continue;
    }

    // `class Foo(StrEnum):` / `class Foo(str, Enum):`
    const en = PY_ENUM_CLASS.exec(line);
    if (en !== null) {
      const name = en[1]!;
      const members: string[] = [];
      let j = i + 1;
      while (j < codeLines.length) {
        const bodyLine = codeLines[j]!;
        if (bodyLine.trim() !== "" && !/^\s/.test(bodyLine)) break;
        const member = /^\s+[A-Za-z_]\w*\s*=\s*(["'])((?:\\.|(?!\1)[^\\\n])*)\1\s*$/.exec(bodyLine);
        if (member !== null) {
          members.push(member[2]!);
          handledLines.add(j + 1);
        }
        j++;
      }
      const unique = [...new Set(members)];
      if (unique.length >= 2) {
        sets.push({ line: lineNo, name, form: "values", members: unique, origin: `${file}:enum:${lineNo}`, checked: false, topLevel: true, exported: !name.startsWith("_") });
      }
      if (!name.startsWith("_") && unique.length >= 3 && unique.length <= 40) {
        universes.push({ kind: "enum", name, file, line: lineNo, members: unique });
      }
      continue;
    }

    // `RE = re.compile(r"...")`
    const reMatch = PY_RE_COMPILE.exec(line);
    if (reMatch !== null) {
      const bound = reMatch[1]!;
      const pattern = reMatch[3]!;
      values.push({ value: pattern, site: { file, line: lineNo, bound, exported: !bound.startsWith("_"), topLevel: true, regex: true, flags: "" } });
      const words = regexWords(pattern);
      for (const alts of regexAlternations(pattern)) {
        const own = new Set(wordsIn(alts));
        const context = words.filter((w) => !own.has(w)).sort();
        sets.push({ line: lineNo, name: `${bound} /…/`, form: "alternation", members: alts, origin: `${file}:re:${lineNo}:${alts.join("|")}`, checked: false, ...(context.length === 0 ? {} : { context }) });
      }
      handledLines.add(lineNo);
      continue;
    }

    // Top-level string constant: `FOO = "..."`
    const c = PY_TOP_CONST.exec(line);
    if (c !== null) {
      const bound = c[1]!;
      const val = c[3]!;
      if (val !== "" && !val.includes("\n") && !/^\.\.?\//.test(val)) {
        values.push({ value: val, site: { file, line: lineNo, bound, exported: !bound.startsWith("_"), topLevel: true } });
      }
      handledLines.add(lineNo);
    }
  }

  // Top-level assignments to list/tuple/set/dict (may span multiple lines).
  const topAssign = /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*(?:(frozenset|set)\(\s*)?([\[(\{])/gm;
  const coveredRanges: [number, number][] = [];
  let am: RegExpExecArray | null;
  while ((am = topAssign.exec(code)) !== null) {
    const name = am[1]!;
    const setWrap = am[2];
    const open = am[3]!;
    const close = open === "[" ? "]" : open === "(" ? ")" : "}";
    const openIdx = am.index + am[0]!.length - 1;
    const closeIdx = findMatching(code, openIdx, open, close);
    if (closeIdx < 0) continue;
    const body = code.slice(openIdx + 1, closeIdx);
    const lineNo = lineAt(code, am.index);
    const exported = !name.startsWith("_");
    coveredRanges.push([openIdx, closeIdx]);

    if (open === "{" && body.includes(":")) {
      // Dict literal: extract top-level string keys.
      const keys: string[] = [];
      let allStringKeys = true;
      let depth = 0;
      let cur = "";
      const entries: string[] = [];
      let quote: string | undefined;
      for (let k = 0; k < body.length; k++) {
        const ch = body[k]!;
        if (quote !== undefined) {
          cur += ch;
          if (ch === "\\" && k + 1 < body.length) cur += body[++k]!;
          else if (ch === quote) quote = undefined;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
          continue;
        }
        if (ch === "[" || ch === "(" || ch === "{") depth++;
        else if (ch === "]" || ch === ")" || ch === "}") depth--;
        if (ch === "," && depth === 0) {
          if (cur.trim() !== "") entries.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
      if (cur.trim() !== "") entries.push(cur.trim());
      for (const entry of entries) {
        const km = /^(["'])((?:\\.|(?!\1)[^\\\n])*)\1\s*:/.exec(entry);
        if (km !== null) keys.push(km[2]!);
        else { allStringKeys = false; break; }
      }
      const unique = [...new Set(keys)];
      if (allStringKeys && unique.length >= 2) {
        sets.push({ line: lineNo, name: `${name} keys`, form: "keys", members: unique, origin: `${file}:dict:${openIdx}`, checked: false, topLevel: true, exported });
        if (exported && unique.length >= 3 && unique.length <= 40) {
          universes.push({ kind: "keys", name, file, line: lineNo, members: unique });
        }
      }
    } else {
      // Check if every top-level element is a string literal.
      const stripped = body.trim().replace(/,\s*$/, "");
      if (stripped !== "" && /^(?:(["'])(?:\\.|(?!\1)[^\\\n])*\1\s*,\s*)+(["'])(?:\\.|(?!\2)[^\\\n])*\2$/.test(stripped)) {
        const members = [...stripped.matchAll(QUOTED)].map((q) => q[2]!);
        const unique = [...new Set(members)];
        if (unique.length >= 2) {
          const isSet = open === "{" || setWrap !== undefined;
          const usedAsSet = exported || new RegExp(`\\bin\\s+${name}\\b`).test(code);
          sets.push({ line: lineNo, name, form: isSet ? "set" : "array", members, origin: `${file}:list:${openIdx}`, checked: false, topLevel: true, exported, usedAsSet });
        }
      }
    }
  }

  // Inline string lists/sets not already covered by a top-level assignment.
  for (const m of PYTHON_MIRRORS_ADVICE.extractLists(code)) {
    if (coveredRanges.some(([s, e]) => m.index >= s && m.index <= e)) continue;
    const unique = [...new Set(m.members)];
    if (unique.length >= 2) {
      sets.push({ line: lineAt(code, m.index), name: "<inline>", form: m.asSet ? "set" : "array", members: m.members, origin: `${file}:inline:${m.index}`, checked: false });
    }
  }

  // Inline string literals (outside lists/top-level constants) so copies of named constants are caught.
  for (const m of code.matchAll(QUOTED)) {
    const idx = m.index ?? 0;
    const val = m[2]!;
    if (val === "" || val.includes("\n") || /^\.\.?\//.test(val)) continue;
    if (coveredRanges.some(([s, e]) => idx >= s && idx <= e)) continue;
    const lineNo = lineAt(code, idx);
    if (handledLines.has(lineNo)) continue;
    const after = code.slice(idx + m[0]!.length, idx + m[0]!.length + 8);
    if (/^\s*:/.test(after)) continue;
    values.push({ value: val, site: { file, line: lineNo, exported: false } });
  }

  const effects = extractPythonEffects(file, code, imports);
  const factsOnly = PYTHON_MIRRORS_ADVICE.mostlyFacts?.(code) === true;

  return {
    sets,
    values,
    typed,
    untyped: false,
    imports,
    factsOnly,
    declarations,
    effects,
    universes,
    identifiers,
    strings,
  };
}

export const PYTHON_MIRRORS: MirrorExtractor = {
  extract,
  resolveImport: resolvePyImport,
};
