/**
 * Plain-text import scanning and canonicalization for migration arrows
 * (migrations.ts) and write-time advice (advice.ts). Dispatches per-language
 * syntax through each active language plugin's hook-fast `syntax.mirrorsAdvice`
 * slot, keeping core language-agnostic and compiler-free.
 */

import { posix } from "node:path";
import { activeLanguages, languageOfFile, syntaxOf } from "../../plugins/languages.ts";
import type { MirrorAdviceSyntax } from "./plugin-types.ts";

/** Look up the hook-fast `mirrorsAdvice` syntax for a file's language, if any. */
export function adviceSyntaxForFile(file: string): { language: string; syntax: MirrorAdviceSyntax } | undefined {
  const language = languageOfFile(file);
  if (language === undefined) return undefined;
  const syntax = syntaxOf(language, "mirrorsAdvice");
  if (syntax === undefined || syntax.acceptsFile?.(file) === false) return undefined;
  return { language, syntax };
}

/** Look up a language plugin's `mirrorsAdvice` syntax by its migration language tag (e.g. "ts", "py", "rs", "go"). */
export function adviceSyntaxForMigrationTag(tag: string): MirrorAdviceSyntax | undefined {
  for (const language of activeLanguages()) {
    const syntax = syntaxOf(language, "mirrorsAdvice");
    if (syntax !== undefined && (syntax.migrationLanguage === tag || language === tag)) return syntax;
  }
  return undefined;
}

/** All git glob pathspecs declared by active language plugins for migration history scanning. */
export function migrationPathspecs(): string[] {
  const specs = new Set<string>();
  for (const language of activeLanguages()) {
    const syntax = syntaxOf(language, "mirrorsAdvice");
    if (syntax === undefined) continue;
    for (const pat of syntax.migrationPathspecs) specs.add(pat);
  }
  return [...specs];
}

/** Whether a file is a build tool config according to its language plugin's `mirrorsAdvice` syntax. */
export function isBuildConfigFile(file: string): boolean {
  return adviceSyntaxForFile(file)?.syntax.isBuildConfig?.(file) === true;
}

/** Extract canonical `"<module>::<symbol>"` imports from a file via its language plugin. */
export function extractImports(file: string, text: string): Set<string> {
  return adviceSyntaxForFile(file)?.syntax.extractImports(file, text) ?? new Set();
}

/** Canonical module identifier for a tracked file via its language plugin. */
export function canonicalFile(file: string): string | undefined {
  return adviceSyntaxForFile(file)?.syntax.canonicalFile(file);
}

/** Whether a tracked file is an index/module-root file (e.g. index.ts, __init__.py, mod.rs). */
export function isIndexFile(file: string): boolean {
  return adviceSyntaxForFile(file)?.syntax.isIndexFile?.(file) === true;
}

/** Whether a file's text contains a project-local/relative import. */
export function hasProjectImport(file: string, text: string): boolean {
  const fn = adviceSyntaxForFile(file)?.syntax.hasProjectImport;
  return fn === undefined ? true : fn(text);
}

/** Whether two canonical imports `from` and `to` represent the same logical symbol moving/wrapping across modules. */
export function isSameLogicalSymbol(from: string, to: string): boolean {
  const [modA, symA] = splitImport(from);
  const [modB, symB] = splitImport(to);
  if (modA === modB || symA !== symB || symA === "*" || symA === "") return false;
  if (symA === "default") return posix.basename(modA) === posix.basename(modB);
  return true;
}

export function splitImport(entry: string): [string, string] {
  const at = entry.lastIndexOf("::");
  return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 2)];
}

function normalizeModPath(mod: string): string {
  return mod.includes("::") ? mod.replace(/::/g, "/") : mod.includes("/") ? mod : mod.replace(/\./g, "/");
}

function moduleDir(mod: string): string {
  const d = posix.dirname(normalizeModPath(mod));
  return d === "." ? "" : d;
}

/**
 * Whether `selfMod` is a same-folder sibling importing an internal module in
 * its own folder while external callers moved to the folder's barrel (`toMod`
 * normalizes to `fromDir`): importing the barrel from inside the same folder
 * would introduce an intra-folder cycle. Language-agnostic across `/`, `.`, `::`.
 */
export function isSameFolderBarrelCaller(selfMod: string, fromMod: string, toMod: string): boolean {
  const fromDir = moduleDir(fromMod);
  if (fromDir === "" || moduleDir(selfMod) !== fromDir) return false;
  const toNorm = normalizeModPath(toMod).replace(/\/(?:index|__init__|mod)$/, "");
  return toNorm === fromDir;
}

/**
 * Whether `fromFile`'s actual source text delegates to `toMod` — either by
 * importing `toMod` (detected language-agnostically via `extractImports`) or
 * via a relative `export ... from "<spec>"` re-export shim resolving to `toMod`.
 */
export function fileDelegatesToTarget(fromFile: string, fromText: string, toMod: string): boolean {
  const toNorm = normalizeModPath(toMod).replace(/\/(?:index|__init__|mod)$/, "");
  for (const imp of extractImports(fromFile, fromText)) {
    const [mod] = splitImport(imp);
    if (mod === toMod || normalizeModPath(mod).replace(/\/(?:index|__init__|mod)$/, "") === toNorm) return true;
  }
  const fromDir = posix.dirname(fromFile);
  for (const m of fromText.matchAll(/\bexport\s+(?:\*|\{[\s\S]*?\})\s+from\s+["']([^"']+)["']/g)) {
    const spec = m[1]!;
    if (!spec.startsWith(".")) continue;
    const joined = posix.normalize(fromDir === "." ? spec : posix.join(fromDir, spec));
    const canon = canonicalFile(joined) ?? joined.replace(/\.[^/.]+$/, "").replace(/\/index$/, "");
    if (canon === toMod || normalizeModPath(canon).replace(/\/(?:index|__init__|mod)$/, "") === toNorm) return true;
  }
  return false;
}

/**
 * Whether `selfMod` is a same-folder sibling importing an internal/facade module
 * in its own folder:
 * - barrel promotion (`isSameFolderBarrelCaller`), where importing the barrel
 *   from inside the same folder would introduce an intra-folder cycle; or
 * - verified local facade shim (`fromDelegatesToTarget === true`), where `fromMod`
 *   genuinely imports or re-exports `toMod` for intra-folder siblings while
 *   cross-folder callers migrated directly to `toMod`.
 */
export function isSameFolderFacadeCaller(
  selfMod: string,
  fromMod: string,
  toMod: string,
  scope: string,
  fromDelegatesToTarget = false,
): boolean {
  if (isSameFolderBarrelCaller(selfMod, fromMod, toMod)) return true;
  if (!fromDelegatesToTarget) return false;
  const fromDir = moduleDir(fromMod);
  if (fromDir === "" || moduleDir(selfMod) !== fromDir) return false;
  const toDir = moduleDir(toMod);
  return fromDir !== toDir && scope !== fromDir;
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
 * Format a target import suggestion for a file at `fromFile`, delegating to
 * the language plugin's `mirrorsAdvice` formatter.
 */
export function formatMigrationImport(
  arrow: { language: string; to: string; targetFile?: string },
  fromFile: string,
  importExtension: boolean
): string {
  const syntax = adviceSyntaxForFile(fromFile)?.syntax ?? adviceSyntaxForMigrationTag(arrow.language);
  if (syntax !== undefined) return syntax.formatMigrationImport(arrow, fromFile, importExtension);
  const [mod, sym] = splitImport(arrow.to);
  return sym === "" || sym === "*" ? mod : `${mod} (${sym})`;
}
