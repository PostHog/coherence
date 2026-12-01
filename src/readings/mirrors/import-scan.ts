/**
 * Plain-text import scanning for migration arrows (migrations.ts) and
 * write-time resurrection advice (advice.ts). Node-only and compiler-free, so
 * hooks stay inside their millisecond latency budget and both the git-history
 * miner and PreToolUse canonicalize imports by one exact rule.
 */

import { posix } from "node:path";

const TS_EXT = /\.[cm]?[jt]sx?$/;
const TS_INDEX_EXT = /\/index\.[cm]?[jt]sx?$/;
const PY_INIT_EXT = /\/__init__\.py$/;
const PY_EXT = /\.py$/;
const ASSET_EXT = /\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|json)$/i;

export function isTsCodeFile(file: string): boolean {
  return TS_EXT.test(file) && !file.endsWith(".d.ts");
}

export function isTsIndexFile(file: string): boolean {
  return TS_INDEX_EXT.test(file);
}

export function isPyCodeFile(file: string): boolean {
  return file.endsWith(".py");
}

/** Canonical dotted module path for a tracked Python file. */
export function canonicalPyFile(file: string): string {
  return file.replace(PY_INIT_EXT, "").replace(PY_EXT, "").replaceAll("/", ".");
}

/** Canonical module name for a TypeScript/JavaScript import specifier from `fromFile`. */
export function canonicalTsModule(fromFile: string, spec: string): string {
  if (!spec.startsWith(".")) return spec;
  let norm = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  norm = norm.replace(TS_EXT, "").replace(/\/index$/, "");
  return norm;
}

/** Canonical module path for a tracked TypeScript/JavaScript project file. */
export function canonicalTsFile(file: string): string {
  return file.replace(TS_EXT, "").replace(/\/index$/, "");
}

/** Whether a canonical TS/JS or Python module specifier points at a project-internal file (rather than a built-in or third-party package). */
export function isInternalModule(mod: string, language: "ts" | "py", trackedCanonical: ReadonlySet<string>): boolean {
  if (language === "ts") {
    if (mod.startsWith("node:") || mod.startsWith("@")) return trackedCanonical.has(mod);
    return trackedCanonical.has(mod);
  }
  return trackedCanonical.has(mod);
}

const TS_IMPORT = /\bimport\s+(type\s+)?(?:\*\s+as\s+([\w$]+)|([\w$]+)(?:\s*,\s*\{([^}]*)\})?|\{([^}]*)\})\s+from\s+["']([^"']+)["']/g;

/**
 * Value imports in TypeScript/JavaScript text (single-line and multi-line),
 * returned as canonical "<module>::<symbol>" strings. Skips `import type`,
 * inline `type Foo` specifiers, and static asset imports.
 */
export function extractTsImports(fromFile: string, text: string): Set<string> {
  const out = new Set<string>();
  // Strip block comments and line comments so commented imports never match.
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  TS_IMPORT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TS_IMPORT.exec(clean)) !== null) {
    if (m[1] !== undefined) continue;
    const rawSpec = m[6]!;
    if (ASSET_EXT.test(rawSpec)) continue;
    const mod = canonicalTsModule(fromFile, rawSpec);
    if (m[2] !== undefined) out.add(`${mod}::*`);
    if (m[3] !== undefined) out.add(`${mod}::default`);
    const named = m[4] ?? m[5];
    if (named !== undefined) {
      for (const part of named.split(",")) {
        const trimmed = part.trim();
        if (trimmed === "" || /^type\s+/.test(trimmed)) continue;
        const orig = trimmed.split(/\s+as\s+/)[0]!.trim();
        if (/^[\w$]+$/.test(orig)) out.add(`${mod}::${orig}`);
      }
    }
  }
  return out;
}

/** Whether TS/JS text contains at least one relative or path-alias project import. */
export function hasRelativeTsImport(text: string): boolean {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  return /\bfrom\s+["'](?:\.\.?\/|~\/|@\/|#)/.test(clean);
}

const PY_FROM_OPEN = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s*\((.*)$/;
const PY_FROM_SINGLE = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+(.+)$/;
const PY_IMPORT = /^\s*import\s+([A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?)*)$/;

/**
 * Imports in Python text, handling both single-line and multi-line parenthesized
 * `from mod import (\n  a,\n  b,\n)` blocks as well as backslash continuations.
 * Skips relative `.foo` imports and wildcard `*`.
 */
export function extractPyImports(text: string): Set<string> {
  const out = new Set<string>();
  const rawLines = text.split("\n");
  // Fold backslash line continuations before scanning.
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
      if (closeAt >= 0) {
        addNames(mod, rest.slice(0, closeAt));
      } else {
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

/** Extract canonical imports from either a TS/JS or Python file. */
export function extractImports(file: string, text: string): Set<string> {
  if (isTsCodeFile(file)) return extractTsImports(file, text);
  if (isPyCodeFile(file)) return extractPyImports(text);
  return new Set();
}

/** Whether two canonical imports `from` and `to` represent the same logical symbol moving/wrapping across modules. */
export function isSameLogicalSymbol(from: string, to: string): boolean {
  const [modA, symA] = splitImport(from);
  const [modB, symB] = splitImport(to);
  if (modA === modB || symA !== symB || symA === "*" || symA === "") return false;
  // Default exports match across modules ONLY when the module basename matches (e.g. PocketGuides/LearnPage -> Learn/LearnPage),
  // never two unrelated default exports (Link::default -> ReaderViewProduct::default).
  if (symA === "default") return posix.basename(modA) === posix.basename(modB);
  return true;
}

export function splitImport(entry: string): [string, string] {
  const at = entry.lastIndexOf("::");
  return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 2)];
}

/** Whether `file` lies inside `scope` (an LCA folder prefix, or "" for project-wide). */
export function inScope(file: string, scope: string): boolean {
  return scope === "" || file === scope || file.startsWith(`${scope}/`);
}

/** Lowest common ancestor folder of a list of repo-relative file paths ("" when they span root folders). */
export function lcaFolder(files: readonly string[]): string {
  if (files.length === 0) return "";
  const parts = files.map((f) => {
    const dir = posix.dirname(f);
    return dir === "." ? [] : dir.split("/");
  });
  let i = 0;
  while (i < parts[0]!.length && parts.every((p) => p[i] === parts[0]![i])) i++;
  return parts[0]!.slice(0, i).join("/");
}

/**
 * Format a target import suggestion for a TS/JS or Python file at `fromFile`.
 * Pure and compiler-free so both write-time advice (advice.ts) and the mirror
 * reading (migrations.ts) share one formatter without violating hook isolation.
 */
export function formatMigrationImport(
  arrow: { language: "ts" | "py"; to: string; targetFile?: string },
  fromFile: string,
  importExtension: boolean
): string {
  const [mod, sym] = splitImport(arrow.to);
  if (arrow.language === "py") {
    return sym === "*" || sym === "" ? `import ${mod}` : `from ${mod} import ${sym}`;
  }
  // Only relativize when `targetFile` was resolved from a relative-import canonical path (canonicalTsFile(targetFile) === mod).
  // Path aliases (`~/...`, `@/...`, `scenes/...`, `lib/...`) and package specifiers (`node:...`, `@scope/pkg`, `lodash/fp`) stay verbatim as written.
  let spec = mod;
  if (arrow.targetFile !== undefined && canonicalTsFile(arrow.targetFile) === mod) {
    let rel = posix.relative(posix.dirname(fromFile), arrow.targetFile);
    if (!rel.startsWith(".")) rel = `./${rel}`;
    spec = importExtension ? rel : rel.replace(TS_INDEX_EXT, "").replace(TS_EXT, "");
  }
  const ident = posix.basename(mod).replace(/[^A-Za-z0-9_$]+([A-Za-z0-9_$]?)/g, (_, c: string) => c.toUpperCase()).replace(/^(\d)/, "_$1") || "mod";
  if (sym === "default") return `import ${ident} from "${spec}"`;
  if (sym === "*" || sym === "") return `import * as ${ident} from "${spec}"`;
  return `import { ${sym} } from "${spec}"`;
}
