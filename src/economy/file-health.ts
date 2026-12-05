/**
 * Intra-component file health delta signals (advisory):
 * - Single-file bloat growth: flags production files that cross or grow
 *   substantially past the line ceiling (`FILE_BLOAT_LINE_CEILING`).
 * - Mutable module-level state proliferation: flags production files that add
 *   multiple new mutable module-level bindings (`let` declarations or mutable
 *   `Map`/`Set`/array/object stores outside `perProcess()` / `Object.freeze()`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { FileBloatDelta, ModuleStateDelta } from "../core/pure.ts";

/** Line ceiling above which substantial single-file growth is flagged as advisory bloat. */
export const FILE_BLOAT_LINE_CEILING = 800;

/** Minimum net line growth to flag a file already above `FILE_BLOAT_LINE_CEILING`. */
export const FILE_BLOAT_MIN_GROWTH = 150;

/** Minimum net line growth when a file newly crosses `FILE_BLOAT_LINE_CEILING`. */
export const FILE_BLOAT_CROSSING_MIN_GROWTH = 50;

/** Minimum newly added mutable module-level bindings in one production file to flag state growth. */
export const MODULE_STATE_MIN_ADDED = 2;

const IGNORED_PATH = /(?:^|\/)(?:\.coherence|dist|build|node_modules|fixtures?)(?:\/|$)/;
const TEST_FILE = /(?:\.(?:test|spec|e2e)\.[^/.]+|(?:^|\/)__tests__\/|(?:^|\/)test_[^/]+\.py$|(?:^|\/)[^/]+_test\.go$)/;
const TS_JS_EXT = /\.(?:[cm]?[tj]sx?)$/;
const CODE_EXT = /\.(?:[cm]?[tj]sx?|py|rs|go|kt|swift|rb|java)$/;
const SCREAMING_CONSTANT = /^[A-Z][A-Z0-9_]+$/;
const MUTABLE_COLLECTION_CTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

function isProductionSource(file: string): boolean {
  const norm = file.replace(/\\/g, "/").replace(/^\.\//, "");
  if (IGNORED_PATH.test(norm)) return false;
  if (norm.endsWith(".spec.md") || norm.endsWith(".practice.md") || norm.endsWith(".md")) return false;
  if (TEST_FILE.test(norm)) return false;
  return CODE_EXT.test(norm);
}

function countLines(text: string | null | undefined): number {
  if (text === null || text === undefined || text === "") return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function isFrozenOrProcessScoped(expr: ts.Expression): boolean {
  const inner = unwrapParens(expr);
  if (ts.isAsExpression(inner) && inner.type.getText().trim() === "const") return true;
  if (ts.isCallExpression(inner)) {
    const callee = inner.expression.getText();
    if (callee === "Object.freeze" || callee === "perProcess") return true;
  }
  return false;
}

function isMutableStoreInitializer(expr: ts.Expression): boolean {
  if (isFrozenOrProcessScoped(expr)) return false;
  const inner = unwrapParens(expr);
  if (ts.isNewExpression(inner) && ts.isIdentifier(inner.expression) && MUTABLE_COLLECTION_CTORS.has(inner.expression.text)) {
    return true;
  }
  if (ts.isArrayLiteralExpression(inner) && inner.elements.length === 0) return true;
  if (ts.isObjectLiteralExpression(inner) && inner.properties.length === 0) return true;
  return false;
}

/**
 * Top-level mutable module state binding names in a source file.
 * Counts top-level `let` bindings and camelCase `const` bindings initialized
 * with mutable collections (`new Map()`, `new Set()`, `new WeakMap()`,
 * `new WeakSet()`) or empty mutable literals (`[]`, `{}`) outside `Object.freeze`
 * and `perProcess`.
 */
export function moduleLevelMutableStores(file: string, text: string): Set<string> {
  const stores = new Set<string>();
  if (!TS_JS_EXT.test(file) || text.trim() === "") return stores;
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isLet = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0;
    const isVar = !isLet && (stmt.declarationList.flags & ts.NodeFlags.Const) === 0;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      if (isLet || isVar) {
        stores.add(name);
      } else if (!SCREAMING_CONSTANT.test(name) && decl.initializer !== undefined && isMutableStoreInitializer(decl.initializer)) {
        stores.add(name);
      }
    }
  }
  return stores;
}

/**
 * Compute intra-component file-bloat and mutable module-state deltas over
 * `changedFiles` using already-fetched `baseOverrides` (zero extra git calls).
 */
export function computeFileHealthDelta(
  root: string,
  changedFiles: readonly string[],
  baseOverrides: ReadonlyMap<string, string | null>,
): { fileBloat: FileBloatDelta[]; moduleStateGrowth: ModuleStateDelta[] } {
  const fileBloat: FileBloatDelta[] = [];
  const moduleStateGrowth: ModuleStateDelta[] = [];

  for (const rawFile of [...new Set(changedFiles)]) {
    const file = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!isProductionSource(file)) continue;
    const full = join(root, file);
    if (!existsSync(full)) continue;
    let headText: string;
    try {
      headText = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const baseText = baseOverrides.get(file) ?? baseOverrides.get(rawFile) ?? null;

    const beforeLines = countLines(baseText);
    const afterLines = countLines(headText);
    const lineGrowth = afterLines - beforeLines;
    if (
      afterLines >= FILE_BLOAT_LINE_CEILING &&
      (lineGrowth >= FILE_BLOAT_MIN_GROWTH || (beforeLines < FILE_BLOAT_LINE_CEILING && lineGrowth >= FILE_BLOAT_CROSSING_MIN_GROWTH))
    ) {
      fileBloat.push({ file, beforeLines, afterLines });
    }

    const headStores = moduleLevelMutableStores(file, headText);
    const baseStores = baseText === null ? new Set<string>() : moduleLevelMutableStores(file, baseText);
    const addedNames = [...headStores].filter((n) => !baseStores.has(n)).sort();
    if (addedNames.length >= MODULE_STATE_MIN_ADDED && headStores.size > baseStores.size) {
      moduleStateGrowth.push({
        file,
        beforeStores: baseStores.size,
        afterStores: headStores.size,
        addedNames,
      });
    }
  }

  fileBloat.sort((a, b) => (b.afterLines - b.beforeLines) - (a.afterLines - a.beforeLines) || b.afterLines - a.afterLines || a.file.localeCompare(b.file));
  moduleStateGrowth.sort((a, b) => b.addedNames.length - a.addedNames.length || b.afterStores - a.afterStores || a.file.localeCompare(b.file));
  return { fileBloat, moduleStateGrowth };
}
