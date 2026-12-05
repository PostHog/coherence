/**
 * Advisory spec-coverage drift detection: flags components that add substantial
 * new runtime behavior (new exported functions/classes, large production-line
 * growth, or new plugin manifest capabilities) without updating the component's
 * `.spec.md` or recording a decision in the session.
 *
 * Advisory only: never fails `spec --check` and never refuses `SubagentStop`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import type { SpecModel } from "./model.ts";

/** Minimum newly added exported runtime symbols in one component to flag advisory spec-coverage drift. */
export const SPEC_COVERAGE_EXPORT_THRESHOLD = 3;

/** Minimum net added production lines in one component to flag advisory spec-coverage drift. */
export const SPEC_COVERAGE_LINES_THRESHOLD = 150;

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
  /** True when the session already recorded a decision covering its changes. */
  hasSessionDecision?: boolean;
}

const IGNORED_PATH = /(?:^|\/)(?:\.coherence|dist|build|node_modules|fixtures?)(?:\/|$)/;
const TEST_FILE = /(?:\.(?:test|spec|e2e)\.[^/.]+|(?:^|\/)__tests__\/|(?:^|\/)test_[^/]+\.py$|(?:^|\/)[^/]+_test\.go$)/;
const TS_JS_EXT = /\.(?:[cm]?[tj]sx?)$/;
const CODE_EXT = /\.(?:[cm]?[tj]sx?|py|rs|go|kt|swift|rb|java)$/;

function normalizeRel(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isProductionSource(file: string): boolean {
  if (IGNORED_PATH.test(file)) return false;
  if (file.endsWith(".spec.md") || file.endsWith(".practice.md") || file.endsWith(".md")) return false;
  if (TEST_FILE.test(file)) return false;
  return CODE_EXT.test(file);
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

function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

/** Runtime exported symbol names declared at top level of a source file. */
export function exportedRuntimeNames(file: string, text: string): Set<string> {
  const out = new Set<string>();
  if (TS_JS_EXT.test(file)) {
    const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
    for (const stmt of sf.statements) {
      if (!hasExportModifier(stmt)) continue;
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
  // Lightweight fallback for Python / Rust / Go top-level runtime definitions.
  for (const m of text.matchAll(/^(?:def\s+([A-Za-z][A-Za-z0-9_]*)|pub\s+(?:async\s+)?fn\s+([A-Za-z][A-Za-z0-9_]*)|func\s+([A-Z][A-Za-z0-9_]*))\s*\(/gm)) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name !== undefined && !name.startsWith("_")) out.add(name);
  }
  return out;
}

function countLines(text: string | undefined): number {
  if (text === undefined || text === "") return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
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
 * Inspect changed files against `base` (default `"HEAD"`) and return components
 * whose runtime surface grew substantially without a matching `.spec.md` update
 * or session decision.
 */
export function detectSpecCoverageDrift(root: string, options: SpecCoverageDriftOptions): SpecCoverageDriftItem[] {
  if (options.hasSessionDecision === true) return [];
  if (options.model.components.length === 0 || options.changedFiles.length === 0) return [];
  const base = options.base ?? "HEAD";
  const normalizedChanged = [...new Set(options.changedFiles.map(normalizeRel))];
  const changedSpecs = new Set(normalizedChanged.filter((f) => f.endsWith(".spec.md")));

  const byComponent = new Map<
    string,
    { specPath: string; newExports: number; addedLines: number; newCapabilities: Set<string>; files: string[] }
  >();

  for (const file of normalizedChanged) {
    const owner = ownerComponentOf(file, options.model);
    if (owner === undefined) continue;
    if (changedSpecs.has(owner.specPath)) continue;

    if (posix.basename(file) === "plugin.json") {
      const headCaps = manifestCapabilities(readDiskText(root, file));
      const baseCaps = manifestCapabilities(readBaseText(root, base, file));
      const addedCaps = [...headCaps].filter((c) => !baseCaps.has(c));
      if (addedCaps.length > 0) {
        const entry = byComponent.get(owner.folder) ?? {
          specPath: owner.specPath,
          newExports: 0,
          addedLines: 0,
          newCapabilities: new Set<string>(),
          files: [],
        };
        for (const c of addedCaps) entry.newCapabilities.add(c);
        entry.files.push(file);
        byComponent.set(owner.folder, entry);
      }
      continue;
    }

    if (!isProductionSource(file)) continue;
    const headText = readDiskText(root, file);
    if (headText === undefined) continue;
    const baseText = readBaseText(root, base, file);
    const headExports = exportedRuntimeNames(file, headText);
    const baseExports = baseText === undefined ? new Set<string>() : exportedRuntimeNames(file, baseText);
    let addedExports = 0;
    for (const name of headExports) if (!baseExports.has(name)) addedExports++;
    const addedLines = Math.max(0, countLines(headText) - countLines(baseText));
    if (addedExports === 0 && addedLines === 0) continue;

    const entry = byComponent.get(owner.folder) ?? {
      specPath: owner.specPath,
      newExports: 0,
      addedLines: 0,
      newCapabilities: new Set<string>(),
      files: [],
    };
    entry.newExports += addedExports;
    entry.addedLines += addedLines;
    entry.files.push(file);
    byComponent.set(owner.folder, entry);
  }

  const out: SpecCoverageDriftItem[] = [];
  for (const [component, info] of byComponent) {
    const newCapabilities = [...info.newCapabilities].sort();
    if (
      newCapabilities.length > 0 ||
      info.newExports >= SPEC_COVERAGE_EXPORT_THRESHOLD ||
      info.addedLines >= SPEC_COVERAGE_LINES_THRESHOLD
    ) {
      out.push({
        component,
        specPath: info.specPath,
        newExports: info.newExports,
        addedLines: info.addedLines,
        newCapabilities,
        files: info.files.sort(),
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
