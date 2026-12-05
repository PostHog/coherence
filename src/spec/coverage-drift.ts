/**
 * Advisory spec-coverage drift detection: flags components whose NET production
 * runtime surface grew substantially (net new exported runtime symbols, net
 * added production lines, or new plugin manifest capabilities) without updating
 * the component's `.spec.md` or recording a decision targeting that component.
 *
 * Design invariants:
 * - Advisory only: never fails `spec --check` and never refuses `SubagentStop`.
 * - Refactor-safe: pairs renames via `git diff --numstat -M -z` and nets gains
 *   against losses across each component, so moving or splitting files within a
 *   component reports zero net drift.
 * - Bounded cost: computes line counts in a single `git diff --numstat -M -z`
 *   call and caps per-file export-symbol parsing at `SPEC_COVERAGE_MAX_EXPORT_FILES`.
 * - Lazy TypeScript: loads TypeScript through `typescriptCompiler()` with a
 *   regex fallback when the optional `typescript` dependency is absent.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type * as TS from "typescript";
import { configIgnore, exclusionOf, walkBounds } from "../adapters/project-files.ts";
import { isSourceFile, isTest } from "../adapters/source.ts";
import { defaultLanguage, languageOfFile } from "../plugins/languages.ts";
import { typescriptCompiler } from "../plugins/specifiers.ts";
import { isStoreFile, loadJournal, readEnforcementConfig, recordTexts, storeOfPath } from "../records/index.ts";
import type { SpecModel } from "./model.ts";

/** Minimum net new exported runtime symbols in one component to flag advisory spec-coverage drift. */
export const SPEC_COVERAGE_EXPORT_THRESHOLD = 3;

/** Minimum net added production lines in one component to flag advisory spec-coverage drift. */
export const SPEC_COVERAGE_LINES_THRESHOLD = 150;

/** Maximum production files parsed for export-symbol diffs; larger diffs rely on the single numstat call. */
export const SPEC_COVERAGE_MAX_EXPORT_FILES = 40;

export interface SpecCoverageDriftItem {
  component: string;
  specPath: string;
  newExports: number;
  addedLines: number;
  newCapabilities: string[];
  files: string[];
}

export interface SpecCoverageDriftOptions {
  /** Base git revision to compare against (defaults to `"HEAD"`). */
  base?: string;
  changedFiles: readonly string[];
  model: SpecModel;
  /** Component folders covered by a recorded decision (`--about <component>`) in this session or diff. */
  coveredComponents?: ReadonlySet<string>;
  /** Optional TypeScript compiler override for tests (`null` simulates missing optional `typescript`). */
  tsOverride?: typeof TS | null;
}

interface NumstatEntry {
  added: number;
  deleted: number;
  oldPath: string;
  newPath: string;
}

const EXTRA_TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:Test|Tests|Spec)\.(?:kt|java|swift)$|_spec\.rb$/;
const DEFAULT_IGNORED_PATH =
  /(?:^|\/)(?:fixtures?|__fixtures__|__mocks__|testdata|generated|__generated__)(?:\/|$)|\.(?:generated|g)\.[^/.]+$/i;

function isDefaultLanguageFile(file: string): boolean {
  const lang = defaultLanguage();
  return languageOfFile(file, [lang]) === lang;
}

function normalizeRel(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function tryTypescript(): typeof TS | undefined {
  try {
    return typescriptCompiler("spec-coverage drift export scanning reads TypeScript AST");
  } catch {
    return undefined;
  }
}

/** Exact line count of a text file (trailing newline does not add an extra line). */
function countFileLines(text: string | undefined): number {
  if (text === undefined || text === "") return 0;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  if (end === 0) return 0;
  let lines = 1;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

/** Single fast `git diff --numstat -M -z --relative <base>` call returning line deltas and rename pairs. */
function readNumstat(root: string, base: string): NumstatEntry[] {
  try {
    const raw = execFileSync("git", ["diff", "--numstat", "-M", "-z", "--relative", base], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    });
    const tokens = raw.split("\0");
    const entries: NumstatEntry[] = [];
    let i = 0;
    while (i < tokens.length) {
      const head = tokens[i++];
      if (!head) continue;
      const parts = head.split("\t");
      if (parts.length < 3) continue;
      const added = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
      const deleted = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
      const pathPart = parts[2]!;
      if (pathPart === "") {
        // Rename/copy format in `-z`: `<added>\t<deleted>\t\0<oldPath>\0<newPath>\0`
        const oldPath = normalizeRel(tokens[i++] ?? "");
        const newPath = normalizeRel(tokens[i++] ?? "");
        if (oldPath !== "" && newPath !== "") entries.push({ added, deleted, oldPath, newPath });
      } else {
        const p = normalizeRel(pathPart);
        entries.push({ added, deleted, oldPath: p, newPath: p });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

/** Single fast `git ls-files --others --exclude-standard` call returning genuinely untracked relative paths. */
function readUntracked(root: string): Set<string> {
  try {
    const raw = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4 * 1024 * 1024,
    });
    return new Set(
      raw
        .split(/\r?\n/)
        .map((s) => normalizeRel(s.trim()))
        .filter((s) => s !== ""),
    );
  } catch {
    return new Set();
  }
}

function readBaseText(root: string, base: string, file: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${base}:./${file}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

function readDiskText(root: string, file: string): string | undefined {
  const full = join(root, file);
  if (!existsSync(full)) return undefined;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return undefined;
  }
}

function hasExportModifier(ts: typeof TS, node: TS.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

/** Runtime exported symbol names declared at top level of a source file (lazy TypeScript AST with regex fallback). */
export function exportedRuntimeNames(file: string, text: string, tsOverride?: typeof TS | null): Set<string> {
  const out = new Set<string>();
  if (isDefaultLanguageFile(file)) {
    const ts = tsOverride === undefined ? tryTypescript() : tsOverride ?? undefined;
    if (ts !== undefined) {
      const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
      for (const stmt of sf.statements) {
        if (!hasExportModifier(ts, stmt)) continue;
        if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name !== undefined) {
          out.add(stmt.name.text);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (
              ts.isIdentifier(decl.name) &&
              decl.initializer !== undefined &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
            ) {
              out.add(decl.name.text);
            }
          }
        }
      }
      return out;
    }
    // Lightweight fallback when optional `typescript` is not installed.
    for (const m of text.matchAll(/^export\s+(?:default\s+)?(?:async\s+function|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|^export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/gm)) {
      const name = m[1] ?? m[2];
      if (name !== undefined) out.add(name);
    }
    return out;
  }
  // Lightweight fallback for Python / Rust / Go top-level runtime definitions.
  for (const m of text.matchAll(/^(?:def\s+([A-Za-z][A-Za-z0-9_]*)|pub\s+(?:async\s+)?fn\s+([A-Za-z][A-Za-z0-9_]*)|func\s+([A-Z][A-Za-z0-9_]*))\s*\(/gm)) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name !== undefined && !name.startsWith("_")) out.add(name);
  }
  return out;
}

function manifestCapabilities(text: string | undefined): Set<string> {
  const caps = new Set<string>();
  if (text === undefined) return caps;
  try {
    const parsed = JSON.parse(text) as { provides?: Record<string, unknown>; contributes?: Record<string, unknown> };
    if (parsed.provides !== null && typeof parsed.provides === "object") {
      for (const [k, v] of Object.entries(parsed.provides)) if (v) caps.add(`provides.${k}`);
    }
    if (parsed.contributes !== null && typeof parsed.contributes === "object") {
      for (const [k, v] of Object.entries(parsed.contributes)) if (v) caps.add(`contributes.${k}`);
    }
  } catch {
    // Malformed manifest is reported by plugin validation, not spec-coverage drift.
  }
  return caps;
}

function ownerComponentOf(file: string, model: SpecModel): { folder: string; specPath: string } | undefined {
  let best: { folder: string; specPath: string } | undefined;
  for (const comp of model.components) {
    const folder = normalizeRel(comp.folder);
    const matches = folder === "." || folder === "" || file === folder || file.startsWith(`${folder}/`);
    if (!matches) continue;
    if (best === undefined || folder.length > best.folder.length) {
      best = { folder: folder === "" ? "." : folder, specPath: normalizeRel(comp.specPath) };
    }
  }
  return best;
}

/**
 * Component folders explicitly covered by decisions recorded for this session
 * (on `Stop`) or in journal files changed by this diff (in `ci report`).
 * Decisions without `about` (or naming a different component) never silence drift.
 */
export function decisionsCoveringComponents(
  root: string,
  options: { session?: string | undefined; changedFiles?: readonly string[] | undefined },
): Set<string> {
  const covered = new Set<string>();
  try {
    if (options.session !== undefined) {
      const { records } = loadJournal(root);
      for (const r of records) {
        if (r.kind !== "decision" || r.session !== options.session || r.about === undefined) continue;
        for (const comp of r.about) covered.add(normalizeRel(comp) || ".");
      }
      return covered;
    }
    if (options.changedFiles !== undefined) {
      const journalFiles = options.changedFiles
        .map(normalizeRel)
        .filter((f) => storeOfPath(f) === "journal" && isStoreFile(f));
      for (const rel of journalFiles) {
        const text = readDiskText(root, rel);
        if (text === undefined) continue;
        for (const line of recordTexts(text)) {
          if (line.trim() === "") continue;
          try {
            const parsed = JSON.parse(line) as { kind?: unknown; about?: unknown };
            if (parsed.kind === "decision" && Array.isArray(parsed.about)) {
              for (const comp of parsed.about) {
                if (typeof comp === "string" && comp.trim() !== "") covered.add(normalizeRel(comp) || ".");
              }
            }
          } catch {
            // Skip malformed lines.
          }
        }
      }
    }
  } catch {
    // Best-effort decision lookup; never blocks advisory drift check.
  }
  return covered;
}

/**
 * Inspect changed files against `base` (default `"HEAD"`) and return components
 * whose NET runtime surface grew substantially without a matching `.spec.md`
 * update or component-scoped decision (`--about <component>`).
 */
export function detectSpecCoverageDrift(root: string, options: SpecCoverageDriftOptions): SpecCoverageDriftItem[] {
  if (options.model.components.length === 0 || options.changedFiles.length === 0) return [];
  const base = options.base ?? "HEAD";
  const normalizedChanged = [...new Set(options.changedFiles.map(normalizeRel))];
  const changedSet = new Set(normalizedChanged);
  const changedSpecs = new Set(normalizedChanged.filter((f) => f.endsWith(".spec.md")));
  const covered = options.coveredComponents ?? new Set<string>();

  const config = readEnforcementConfig(root);
  const bounds = walkBounds(root, configIgnore(root));
  const languages = config.languages;
  const isExcluded = (file: string): boolean =>
    exclusionOf(file, bounds) !== undefined || DEFAULT_IGNORED_PATH.test(file);
  const isProdCode = (file: string): boolean => {
    if (file.startsWith(".coherence/") || file.endsWith(".spec.md") || file.endsWith(".practice.md") || file.endsWith(".md")) return false;
    if (isExcluded(file)) return false;
    if (isTest(file, config.testFolders) || EXTRA_TEST_PATH.test(file)) return false;
    return languages.some((l) => isSourceFile(file, l));
  };

  // Track which components `changedFiles` touches so deletions in those same
  // components (e.g. a file written via Write and the old file deleted via rm)
  // are paired against additions even when the delete wasn't recorded in sessionPatch.
  const touchedComponents = new Set<string>();
  for (const file of normalizedChanged) {
    if (isExcluded(file)) continue;
    const owner = ownerComponentOf(file, options.model);
    if (owner !== undefined) touchedComponents.add(owner.folder);
  }

  // Single fast `git diff --numstat -M -z` call for net lines and rename pairs.
  const numstats = readNumstat(root, base);
  const numstatByNew = new Map<string, NumstatEntry>();
  const renamedFrom = new Map<string, string>();
  const seenTracked = new Set<string>();
  for (const entry of numstats) {
    const directlyChanged = changedSet.has(entry.newPath) || changedSet.has(entry.oldPath);
    const deletedInTouchedComponent =
      !directlyChanged &&
      entry.deleted > 0 &&
      !existsSync(join(root, entry.newPath)) &&
      (() => {
        const owner = ownerComponentOf(entry.oldPath, options.model);
        return owner !== undefined && touchedComponents.has(owner.folder);
      })();
    if (!directlyChanged && !deletedInTouchedComponent) continue;
    numstatByNew.set(entry.newPath, entry);
    seenTracked.add(entry.newPath);
    seenTracked.add(entry.oldPath);
    if (entry.oldPath !== entry.newPath) renamedFrom.set(entry.newPath, entry.oldPath);
  }

  interface ComponentAccum {
    specPath: string;
    netLines: number;
    newCapabilities: Set<string>;
    files: Set<string>;
    /** Pairs of (basePath, headPath) for production code files touched in this component. */
    codePairs: { basePath: string; headPath: string }[];
  }

  const byComponent = new Map<string, ComponentAccum>();
  const getOrCreate = (owner: { folder: string; specPath: string }): ComponentAccum => {
    let acc = byComponent.get(owner.folder);
    if (acc === undefined) {
      acc = { specPath: owner.specPath, netLines: 0, newCapabilities: new Set(), files: new Set(), codePairs: [] };
      byComponent.set(owner.folder, acc);
    }
    return acc;
  };

  // 1. Account for all tracked diff entries (including renames and deletions) so splits/moves net to 0.
  for (const entry of numstatByNew.values()) {
    const newExcluded = isExcluded(entry.newPath);
    if (!newExcluded && posix.basename(entry.newPath) === "plugin.json") {
      const owner = ownerComponentOf(entry.newPath, options.model);
      if (owner !== undefined && !changedSpecs.has(owner.specPath) && !covered.has(owner.folder)) {
        const headCaps = manifestCapabilities(readDiskText(root, entry.newPath));
        const baseCaps = manifestCapabilities(readBaseText(root, base, entry.oldPath));
        const addedCaps = [...headCaps].filter((c) => !baseCaps.has(c));
        if (addedCaps.length > 0) {
          const acc = getOrCreate(owner);
          for (const c of addedCaps) acc.newCapabilities.add(c);
          acc.files.add(entry.newPath);
        }
      }
      continue;
    }

    const oldIsProd = isProdCode(entry.oldPath);
    const newIsProd = isProdCode(entry.newPath);
    if (!oldIsProd && !newIsProd) continue;

    const oldOwner = oldIsProd ? ownerComponentOf(entry.oldPath, options.model) : undefined;
    const newOwner = newIsProd ? ownerComponentOf(entry.newPath, options.model) : undefined;

    if (oldOwner !== undefined && newOwner !== undefined && oldOwner.folder === newOwner.folder) {
      if (changedSpecs.has(newOwner.specPath) || covered.has(newOwner.folder)) continue;
      const acc = getOrCreate(newOwner);
      acc.netLines += entry.added - entry.deleted;
      acc.files.add(entry.newPath);
      acc.codePairs.push({ basePath: entry.oldPath, headPath: entry.newPath });
    } else {
      // Cross-component move, deletion, or creation.
      if (newOwner !== undefined && !changedSpecs.has(newOwner.specPath) && !covered.has(newOwner.folder)) {
        const acc = getOrCreate(newOwner);
        acc.netLines += entry.oldPath === entry.newPath ? entry.added - entry.deleted : countFileLines(readDiskText(root, entry.newPath));
        acc.files.add(entry.newPath);
        acc.codePairs.push({ basePath: entry.oldPath === entry.newPath ? entry.oldPath : "", headPath: entry.newPath });
      }
      if (oldOwner !== undefined && oldOwner.folder !== newOwner?.folder && !changedSpecs.has(oldOwner.specPath) && !covered.has(oldOwner.folder)) {
        const acc = getOrCreate(oldOwner);
        acc.netLines -= entry.deleted > 0 ? entry.deleted : countFileLines(readBaseText(root, base, entry.oldPath));
        acc.codePairs.push({ basePath: entry.oldPath, headPath: "" });
      }
    }
  }

  // 2. Account for genuinely untracked new files in `changedFiles` not present in `git diff --numstat`.
  //    Already-committed unchanged files (e.g. from an earlier branch's sessionPatch) are skipped cleanly.
  const untracked = readUntracked(root);
  for (const file of normalizedChanged) {
    if (seenTracked.has(file) || !untracked.has(file)) continue;
    if (isExcluded(file)) continue;
    const owner = ownerComponentOf(file, options.model);
    if (owner === undefined || changedSpecs.has(owner.specPath) || covered.has(owner.folder)) continue;

    if (posix.basename(file) === "plugin.json") {
      const headCaps = manifestCapabilities(readDiskText(root, file));
      if (headCaps.size > 0) {
        const acc = getOrCreate(owner);
        for (const c of headCaps) acc.newCapabilities.add(c);
        acc.files.add(file);
      }
      continue;
    }

    if (!isProdCode(file)) continue;
    const headText = readDiskText(root, file);
    if (headText === undefined) continue;
    const acc = getOrCreate(owner);
    acc.netLines += countFileLines(headText);
    acc.files.add(file);
    acc.codePairs.push({ basePath: "", headPath: file });
  }

  // 3. Component-level NET exported runtime symbols (capped at SPEC_COVERAGE_MAX_EXPORT_FILES total files).
  let totalPairs = 0;
  for (const acc of byComponent.values()) totalPairs += acc.codePairs.length;
  const parseExports = totalPairs <= SPEC_COVERAGE_MAX_EXPORT_FILES;
  const ts = parseExports ? (options.tsOverride === undefined ? tryTypescript() : options.tsOverride ?? undefined) : undefined;

  const out: SpecCoverageDriftItem[] = [];
  for (const [component, acc] of byComponent) {
    let netNewExports = 0;
    if (parseExports && acc.codePairs.length > 0) {
      const addedCounts = new Map<string, number>();
      const removedCounts = new Map<string, number>();
      for (const { basePath, headPath } of acc.codePairs) {
        const headText = headPath !== "" ? readDiskText(root, headPath) : undefined;
        const baseText = basePath !== "" ? readBaseText(root, base, basePath) : undefined;
        const headExports = headText !== undefined ? exportedRuntimeNames(headPath, headText, ts ?? null) : new Set<string>();
        const baseExports = baseText !== undefined ? exportedRuntimeNames(basePath, baseText, ts ?? null) : new Set<string>();
        for (const name of headExports) {
          if (!baseExports.has(name)) addedCounts.set(name, (addedCounts.get(name) ?? 0) + 1);
        }
        for (const name of baseExports) {
          if (!headExports.has(name)) removedCounts.set(name, (removedCounts.get(name) ?? 0) + 1);
        }
      }
      for (const [name, added] of addedCounts) {
        const removed = removedCounts.get(name) ?? 0;
        if (added > removed) netNewExports += added - removed;
      }
    }

    const newCapabilities = [...acc.newCapabilities].sort();
    const netLines = Math.max(0, acc.netLines);
    if (
      newCapabilities.length > 0 ||
      netNewExports >= SPEC_COVERAGE_EXPORT_THRESHOLD ||
      netLines >= SPEC_COVERAGE_LINES_THRESHOLD
    ) {
      out.push({
        component,
        specPath: acc.specPath,
        newExports: netNewExports,
        addedLines: netLines,
        newCapabilities,
        files: [...acc.files].sort(),
      });
    }
  }
  return out.sort((a, b) => b.newExports - a.newExports || b.addedLines - a.addedLines || a.component.localeCompare(b.component));
}

/** One compact advisory line summarizing uncovered new runtime behavior (empty when none). */
export function formatSpecCoverageDrift(items: readonly SpecCoverageDriftItem[]): string {
  if (items.length === 0) return "";
  const shown = items.slice(0, 3).map((item) => {
    const parts: string[] = [];
    if (item.newCapabilities.length > 0) parts.push(item.newCapabilities.join(", "));
    if (item.newExports > 0) parts.push(`+${item.newExports} export${item.newExports === 1 ? "" : "s"}`);
    if (item.addedLines > 0) parts.push(`+${item.addedLines} lines`);
    return `${item.component} (${parts.join(", ")}; update ${item.specPath} or record a decision)`;
  });
  const more = items.length > 3 ? ` (+${items.length - 3} more)` : "";
  return `Uncovered new runtime surface: ${shown.join("; ")}${more}`;
}
