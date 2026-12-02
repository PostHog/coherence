/**
 * Off-loop Mirrors extractor for Go (`syntax.mirrors`).
 * Pure JavaScript scanner extracting `[]string{...}` slices, `map[string]...`
 * registry keys, `switch` string `case` labels, `const` strings, imports,
 * differs-on-purpose comments, and bounded stdlib side-effect motifs.
 */

import { posix } from "node:path";
import {
  DIFFERS,
  type AdviceUniverse,
  type FileMirrorFacts,
  type FunctionEffects,
  type MirrorExtractor,
  type MirrorFileInput,
  type MirrorModuleImport,
  type MirrorSetCandidate,
  type ValueSite,
} from "../../src/plugins/api.ts";
import { GO_MIRRORS_ADVICE } from "./go-mirrors-advice.ts";

const QUOTED = /"((?:\\.|[^"\\\n])*)"/g;
const GO_CONST_LINE = /^\s*(?:const\s+)?([A-Za-z_]\w*)(?:\s+string)?\s*=\s*"((?:\\.|[^"\\\n])*)"\s*$/;
const GO_TOP_SLICE = /^(?:var\s+)?([A-Za-z_]\w*)\s*=\s*\[\s*(?:\.\.\.)?\s*\]string\s*\{/gm;
const GO_TOP_MAP = /^(?:var\s+)?([A-Za-z_]\w*)\s*=\s*map\[string\][^{\n]+\{/gm;
const GO_FUNC = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/gm;

const GO_EFFECT_PKGS = new Set([
  "os", "os/exec", "path/filepath", "encoding/json", "net/http", "crypto/sha256", "sync", "database/sql",
]);

function isExportedGo(name: string): boolean {
  const c = name.charCodeAt(0);
  return c >= 65 && c <= 90;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function findMatching(code: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = openIdx; i < code.length; i++) {
    const c = code[i]!;
    if (quote !== undefined) {
      if (quote === '"' && c === "\\") i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "`") {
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

function resolveGoImport(tracked: ReadonlySet<string>, _from: string, spec: string): string | undefined {
  // Match suffix of module import path against tracked directories in the repository.
  const segments = spec.split("/").filter((s) => s !== "");
  for (let i = 0; i < segments.length; i++) {
    const suffix = segments.slice(i).join("/");
    for (const p of tracked) {
      if (p.endsWith(".go") && !p.endsWith("_test.go") && posix.dirname(p) === suffix) return p;
    }
  }
  return undefined;
}

function extractGoEffects(file: string, code: string, imports: readonly MirrorModuleImport[]): FunctionEffects[] {
  const localToPkg = new Map<string, string>();
  for (const imp of imports) {
    if (!GO_EFFECT_PKGS.has(imp.spec)) continue;
    const pkgName = posix.basename(imp.spec);
    localToPkg.set(pkgName, imp.spec);
  }
  if (localToPkg.size === 0) return [];
  const out: FunctionEffects[] = [];
  GO_FUNC.lastIndex = 0;
  let fm: RegExpExecArray | null;
  while ((fm = GO_FUNC.exec(code)) !== null) {
    const fn = fm[1]!;
    const exported = isExportedGo(fn);
    const brace = code.indexOf("{", fm.index + fm[0]!.length);
    if (brace < 0) continue;
    const end = findMatching(code, brace, "{", "}");
    if (end < 0) continue;
    const body = code.slice(brace + 1, end);
    const prims = new Set<string>();
    for (const call of body.matchAll(/\b([A-Za-z_]\w*)\.([A-Z]\w*)\s*\(/g)) {
      const pkg = localToPkg.get(call[1]!);
      if (pkg !== undefined) prims.add(`go:${pkg}::${call[2]}`);
    }
    if (prims.size >= 2 && prims.size <= 12) {
      out.push({ file, fn, line: lineAt(code, fm.index), exported, primitives: [...prims].sort() });
    }
  }
  return out;
}

function extract({ file, text, isTest }: MirrorFileInput): FileMirrorFacts {
  const sets: MirrorSetCandidate[] = [];
  const values: { value: string; site: ValueSite }[] = [];
  const imports: MirrorModuleImport[] = [];
  const declarations: { line: number; home: string; why: string }[] = [];
  const universes: AdviceUniverse[] = [];
  const identifiers: string[] = [];
  const strings: string[] = [];

  const code = GO_MIRRORS_ADVICE.stripComments(text);

  for (const entry of GO_MIRRORS_ADVICE.extractImports(file, text)) {
    const at = entry.lastIndexOf("::");
    const spec = at < 0 ? entry : entry.slice(0, at);
    imports.push({ spec, typeOnly: false, names: [] });
  }

  if (isTest) return { sets, values, imports };

  text.split("\n").forEach((l, i) => {
    const m = DIFFERS.exec(l);
    if (m !== null) declarations.push({ line: i + 1, home: m[1]!, why: m[2]!.trim() });
  });

  for (const m of code.matchAll(/\b[A-Za-z_]\w*\b/g)) identifiers.push(m[0]!);
  for (const m of code.matchAll(QUOTED)) strings.push(m[1]!);

  const handledLines = new Set<number>();
  const codeLines = code.split("\n");
  let inConstBlock = false;
  codeLines.forEach((line, i) => {
    const lineNo = i + 1;
    if (/^\s*const\s*\(\s*$/.test(line)) {
      inConstBlock = true;
      return;
    }
    if (inConstBlock && /^\s*\)/.test(line)) {
      inConstBlock = false;
      return;
    }
    if (inConstBlock || /^\s*const\s+/.test(line)) {
      const c = GO_CONST_LINE.exec(line);
      if (c !== null) {
        const bound = c[1]!;
        const val = c[2]!;
        if (val !== "" && !val.includes("\n")) {
          values.push({ value: val, site: { file, line: lineNo, bound, exported: isExportedGo(bound), topLevel: true } });
          handledLines.add(lineNo);
        }
      }
    }
  });

  const coveredRanges: [number, number][] = [];

  GO_TOP_SLICE.lastIndex = 0;
  let sm: RegExpExecArray | null;
  while ((sm = GO_TOP_SLICE.exec(code)) !== null) {
    const name = sm[1]!;
    const openIdx = sm.index + sm[0]!.length - 1;
    const closeIdx = findMatching(code, openIdx, "{", "}");
    if (closeIdx < 0) continue;
    const body = code.slice(openIdx + 1, closeIdx).trim().replace(/,\s*$/, "");
    coveredRanges.push([openIdx, closeIdx]);
    if (/^(?:"(?:\\.|[^"\\\n])*"\s*,\s*)+"(?:\\.|[^"\\\n])*"$/.test(body)) {
      const members = [...body.matchAll(QUOTED)].map((q) => q[1]!);
      const unique = [...new Set(members)];
      if (unique.length >= 2) {
        const exported = isExportedGo(name);
        sets.push({ line: lineAt(code, sm.index), name, form: "array", members, origin: `${file}:slice:${openIdx}`, checked: false, topLevel: true, exported, usedAsSet: true });
      }
    }
  }

  GO_TOP_MAP.lastIndex = 0;
  let mm: RegExpExecArray | null;
  while ((mm = GO_TOP_MAP.exec(code)) !== null) {
    const name = mm[1]!;
    const openIdx = mm.index + mm[0]!.length - 1;
    const closeIdx = findMatching(code, openIdx, "{", "}");
    if (closeIdx < 0) continue;
    const body = code.slice(openIdx + 1, closeIdx);
    coveredRanges.push([openIdx, closeIdx]);
    const keys: string[] = [];
    for (const km of body.matchAll(/^\s*"((?:\\.|[^"\\\n])*)"\s*:/gm)) keys.push(km[1]!);
    const unique = [...new Set(keys)];
    const exported = isExportedGo(name);
    if (unique.length >= 2) {
      const lineNo = lineAt(code, mm.index);
      sets.push({ line: lineNo, name: `${name} keys`, form: "keys", members: unique, origin: `${file}:map:${openIdx}`, checked: false, topLevel: true, exported });
      if (exported && unique.length >= 3 && unique.length <= 40) {
        universes.push({ kind: "keys", name, file, line: lineNo, members: unique });
      }
    }
  }

  for (const m of GO_MIRRORS_ADVICE.extractLists(code)) {
    if (coveredRanges.some(([s, e]) => m.index >= s && m.index <= e)) continue;
    const unique = [...new Set(m.members)];
    if (unique.length >= 2) {
      sets.push({ line: lineAt(code, m.index), name: "<inline>", form: "array", members: m.members, origin: `${file}:inline:${m.index}`, checked: false });
    }
  }

  // `switch x { case "a": ... case "b", "c": ... default: ... }`
  const switchRe = /\bswitch\b[^{]*\{/g;
  let sw: RegExpExecArray | null;
  while ((sw = switchRe.exec(code)) !== null) {
    const openIdx = sw.index + sw[0]!.length - 1;
    const closeIdx = findMatching(code, openIdx, "{", "}");
    if (closeIdx < 0) continue;
    const body = code.slice(openIdx + 1, closeIdx);
    const labels: string[] = [];
    const hasDefault = /^\s*default\s*:/m.test(body);
    for (const cm of body.matchAll(/^\s*case\s+([^:\n]+):/gm)) {
      for (const q of cm[1]!.matchAll(QUOTED)) labels.push(q[1]!);
    }
    const unique = [...new Set(labels)];
    if (unique.length >= 2) {
      sets.push({ line: lineAt(code, sw.index), name: "switch", form: "cases", members: unique, origin: `${file}:switch:${openIdx}`, checked: false, open: hasDefault });
    }
  }

  for (const m of code.matchAll(QUOTED)) {
    const idx = m.index ?? 0;
    const val = m[1]!;
    if (val === "" || val.includes("\n") || /^\.\.?\//.test(val)) continue;
    if (coveredRanges.some(([s, e]) => idx >= s && idx <= e)) continue;
    const lineNo = lineAt(code, idx);
    if (handledLines.has(lineNo)) continue;
    const lineStart = code.lastIndexOf("\n", idx - 1) + 1;
    if (/^\s*import\b/.test(code.slice(lineStart, idx))) continue;
    values.push({ value: val, site: { file, line: lineNo, exported: false } });
  }

  const effects = extractGoEffects(file, code, imports);

  return {
    sets,
    values,
    untyped: false,
    imports,
    declarations,
    effects,
    universes,
    identifiers,
    strings,
  };
}

export const GO_MIRRORS: MirrorExtractor = {
  extract,
  resolveImport: resolveGoImport,
};
