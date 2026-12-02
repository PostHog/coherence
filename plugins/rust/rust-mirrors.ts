/**
 * Off-loop Mirrors extractor for Rust (`syntax.mirrors`).
 * Pure JavaScript scanner extracting string slices/arrays/vecs, match string
 * arms, named string constants, `use` imports with crate/super resolution,
 * differs-on-purpose comments, and bounded std/tokio/reqwest/serde_json
 * side-effect motifs.
 */

import { posix } from "node:path";
import {
  DIFFERS,
  type FileMirrorFacts,
  type FunctionEffects,
  type MirrorExtractor,
  type MirrorFileInput,
  type MirrorModuleImport,
  type MirrorSetCandidate,
  type ValueSite,
} from "../../src/plugins/api.ts";
import { RUST_MIRRORS_ADVICE } from "./rust-mirrors-advice.ts";

const QUOTED = /"((?:\\.|[^"\\\n])*)"/g;
const RS_CONST_STR = /^\s*(pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z_][A-Z0-9_]*)\s*:\s*&(?:'static\s+)?str\s*=\s*"((?:\\.|[^"\\\n])*)"\s*;/;
const RS_CONST_SLICE = /^\s*(pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z_][A-Z0-9_]*)\s*:[^=]+=\s*&?\s*\[/;
const RS_FN = /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/;

const RS_EFFECT_PREFIXES = [
  "std::fs", "std::process", "std::net", "std::sync", "tokio::fs", "tokio::process", "reqwest", "serde_json",
];

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function findMatching(code: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < code.length; i++) {
    const c = code[i]!;
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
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

function resolveRsImport(tracked: ReadonlySet<string>, from: string, spec: string): string | undefined {
  const parts = spec.split("::").filter((p) => p !== "");
  if (parts.length === 0) return undefined;
  let baseDir: string;
  let rest: string[];
  if (parts[0] === "crate") {
    const srcAt = from.indexOf("src/");
    baseDir = srcAt >= 0 ? from.slice(0, srcAt + 3) : "src";
    rest = parts.slice(1);
  } else if (parts[0] === "super") {
    baseDir = posix.dirname(posix.dirname(from));
    rest = parts.slice(1);
  } else if (parts[0] === "self") {
    baseDir = posix.dirname(from);
    rest = parts.slice(1);
  } else {
    return undefined;
  }
  const rel = rest.join("/");
  for (const c of [`${baseDir}/${rel}.rs`, `${baseDir}/${rel}/mod.rs`, ...(rel === "" ? [`${baseDir}/lib.rs`] : [])]) {
    const norm = posix.normalize(c);
    if (tracked.has(norm)) return norm;
  }
  return undefined;
}

function extractRustEffects(file: string, code: string, imports: readonly MirrorModuleImport[]): FunctionEffects[] {
  const localToExt = new Map<string, string>();
  for (const imp of imports) {
    const prefix = RS_EFFECT_PREFIXES.find((p) => imp.spec === p || imp.spec.startsWith(`${p}::`));
    if (prefix === undefined) continue;
    for (const name of imp.names) localToExt.set(name, `rs:${imp.spec}::${name}`);
  }
  const out: FunctionEffects[] = [];
  const fnRe = new RegExp(RS_FN.source, "gm");
  let fm: RegExpExecArray | null;
  while ((fm = fnRe.exec(code)) !== null) {
    const exported = fm[1] !== undefined;
    const fn = fm[2]!;
    const brace = code.indexOf("{", fm.index + fm[0]!.length);
    if (brace < 0) continue;
    const end = findMatching(code, brace, "{", "}");
    if (end < 0) continue;
    const body = code.slice(brace + 1, end);
    const prims = new Set<string>();
    for (const m of body.matchAll(/\b((?:std|tokio)::(?:fs|process|net|sync)|reqwest|serde_json)::([A-Za-z_]\w*(?:::[A-Za-z_]\w*)?)/g)) {
      prims.add(`rs:${m[1]}::${m[2]}`);
    }
    for (const [local, ext] of localToExt) {
      if (new RegExp(`\\b${local}\\b`).test(body)) prims.add(ext);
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
  const identifiers: string[] = [];
  const strings: string[] = [];

  const code = RUST_MIRRORS_ADVICE.stripComments(text);

  const bySpec = new Map<string, Set<string>>();
  for (const entry of RUST_MIRRORS_ADVICE.extractImports(file, text)) {
    const at = entry.lastIndexOf("::");
    if (at < 0) continue;
    const spec = entry.slice(0, at);
    const sym = entry.slice(at + 2);
    let set = bySpec.get(spec);
    if (set === undefined) {
      set = new Set();
      bySpec.set(spec, set);
    }
    set.add(sym);
  }
  for (const [spec, names] of bySpec) imports.push({ spec, typeOnly: false, names: [...names] });

  if (isTest) return { sets, values, imports };

  text.split("\n").forEach((l, i) => {
    const m = DIFFERS.exec(l);
    if (m !== null) declarations.push({ line: i + 1, home: m[1]!, why: m[2]!.trim() });
  });

  for (const m of code.matchAll(/\b[A-Za-z_]\w*\b/g)) identifiers.push(m[0]!);
  for (const m of code.matchAll(QUOTED)) strings.push(m[1]!);

  const handledLines = new Set<number>();
  const codeLines = code.split("\n");
  codeLines.forEach((line, i) => {
    const c = RS_CONST_STR.exec(line);
    if (c !== null) {
      const exported = c[1] !== undefined;
      const bound = c[2]!;
      const val = c[3]!;
      if (val !== "" && !val.includes("\n")) {
        values.push({ value: val, site: { file, line: i + 1, bound, exported, topLevel: true } });
        handledLines.add(i + 1);
      }
    }
  });

  const coveredRanges: [number, number][] = [];
  const sliceRe = new RegExp(RS_CONST_SLICE.source, "gm");
  let sm: RegExpExecArray | null;
  while ((sm = sliceRe.exec(code)) !== null) {
    const exported = sm[1] !== undefined;
    const name = sm[2]!;
    const openIdx = sm.index + sm[0]!.length - 1;
    const closeIdx = findMatching(code, openIdx, "[", "]");
    if (closeIdx < 0) continue;
    const body = code.slice(openIdx + 1, closeIdx).trim().replace(/,\s*$/, "");
    coveredRanges.push([openIdx, closeIdx]);
    if (/^(?:"(?:\\.|[^"\\\n])*"\s*,\s*)+"(?:\\.|[^"\\\n])*"$/.test(body)) {
      const members = [...body.matchAll(QUOTED)].map((q) => q[1]!);
      const unique = [...new Set(members)];
      if (unique.length >= 2) {
        const lineNo = lineAt(code, sm.index);
        const usedAsSet = exported || new RegExp(`\\b${name}\\.(?:contains|iter)\\b`).test(code);
        sets.push({ line: lineNo, name, form: "array", members, origin: `${file}:const:${openIdx}`, checked: false, topLevel: true, exported, usedAsSet });
      }
    }
  }

  // Inline string slices / vec![...]
  for (const m of RUST_MIRRORS_ADVICE.extractLists(code)) {
    if (coveredRanges.some(([s, e]) => m.index >= s && m.index <= e)) continue;
    const unique = [...new Set(m.members)];
    if (unique.length >= 2) {
      sets.push({ line: lineAt(code, m.index), name: "<inline>", form: "array", members: m.members, origin: `${file}:inline:${m.index}`, checked: false });
    }
  }

  // String match arms: `match expr { "a" => ..., "b" => ..., _ => ... }`
  const matchRe = /\bmatch\s+[^{]+\{/g;
  let mm: RegExpExecArray | null;
  while ((mm = matchRe.exec(code)) !== null) {
    const openIdx = mm.index + mm[0]!.length - 1;
    const closeIdx = findMatching(code, openIdx, "{", "}");
    if (closeIdx < 0) continue;
    const body = code.slice(openIdx + 1, closeIdx);
    const labels: string[] = [];
    let hasWildcard = false;
    for (const arm of body.matchAll(/^\s*((?:"(?:\\.|[^"\\\n])*"(?:\s*\|\s*"(?:\\.|[^"\\\n])*")*)|_)\s*=>/gm)) {
      if (arm[1] === "_") hasWildcard = true;
      else for (const q of arm[1]!.matchAll(QUOTED)) labels.push(q[1]!);
    }
    const unique = [...new Set(labels)];
    if (unique.length >= 2) {
      sets.push({ line: lineAt(code, mm.index), name: "match", form: "cases", members: unique, origin: `${file}:match:${openIdx}`, checked: false, open: hasWildcard });
    }
  }

  // Inline string values outside lists and handled const lines.
  for (const m of code.matchAll(QUOTED)) {
    const idx = m.index ?? 0;
    const val = m[1]!;
    if (val === "" || val.includes("\n") || /^\.\.?\//.test(val)) continue;
    if (coveredRanges.some(([s, e]) => idx >= s && idx <= e)) continue;
    const lineNo = lineAt(code, idx);
    if (handledLines.has(lineNo)) continue;
    values.push({ value: val, site: { file, line: lineNo, exported: false } });
  }

  const effects = extractRustEffects(file, code, imports);

  return {
    sets,
    values,
    untyped: false,
    imports,
    declarations,
    effects,
    identifiers,
    strings,
  };
}

export const RUST_MIRRORS: MirrorExtractor = {
  extract,
  resolveImport: resolveRsImport,
};
