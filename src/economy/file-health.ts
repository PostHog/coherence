/**
 * Intra-component file health delta signals (advisory):
 * - Single-file bloat growth: flags production files that cross or grow
 *   substantially past the line ceiling (`FILE_BLOAT_LINE_CEILING`).
 * - Mutable module-level state proliferation: flags production files that add
 *   multiple new mutable module-level bindings (`let`/`var` declarations or
 *   top-level mutable `Map`/`Set`/array/object stores that the file mutates,
 *   outside `perProcess()` / `Object.freeze()` / `as const`).
 *
 * Loads TypeScript lazily via `typescriptCompiler()` so projects without the
 * optional `typescript` dependency still run boundaries and hooks cleanly
 * (falling back to line-count bloat signals only).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type * as TS from "typescript";
import { configIgnore, exclusionOf, walkBounds } from "../adapters/project-files.ts";
import type { FileBloatDelta, ModuleStateDelta } from "../core/pure.ts";
import { defaultLanguage, languageOfFile } from "../plugins/languages.ts";
import { typescriptCompiler } from "../plugins/specifiers.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { isSourceFile, isTest } from "./source.ts";

/** Line ceiling above which substantial single-file growth is flagged as advisory bloat. */
export const FILE_BLOAT_LINE_CEILING = 800;

/** Minimum net line growth to flag a file already above `FILE_BLOAT_LINE_CEILING`. */
export const FILE_BLOAT_MIN_GROWTH = 150;

/** Minimum net line growth when a file newly crosses `FILE_BLOAT_LINE_CEILING`. */
export const FILE_BLOAT_CROSSING_MIN_GROWTH = 50;

/** Minimum newly added mutable module-level bindings in one production file to flag state growth. */
export const MODULE_STATE_MIN_ADDED = 2;

function isDefaultLanguageFile(file: string): boolean {
  const lang = defaultLanguage();
  return languageOfFile(file, [lang]) === lang;
}

const MUTABLE_COLLECTION_CTORS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const MUTATING_METHODS = new Set([
  "set",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);

function tryTypescript(loader: () => typeof TS = () => typescriptCompiler("intra-component module-state checks read TypeScript AST")): typeof TS | undefined {
  try {
    return loader();
  } catch {
    return undefined;
  }
}

/** Exact line count of a text file (trailing newline does not add an extra line). */
export function countFileLines(text: string | null | undefined): number {
  if (text === null || text === undefined || text === "") return 0;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  if (end === 0) return 0;
  let lines = 1;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

function unwrapParens(ts: typeof TS, expr: TS.Expression): TS.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function isFrozenOrProcessScoped(ts: typeof TS, expr: TS.Expression): boolean {
  const inner = unwrapParens(ts, expr);
  if (ts.isAsExpression(inner) && inner.type.getText().trim() === "const") return true;
  if (ts.isCallExpression(inner)) {
    const callee = inner.expression.getText();
    if (callee === "Object.freeze" || callee === "perProcess") return true;
  }
  return false;
}

function isCandidateStoreInitializer(ts: typeof TS, expr: TS.Expression): boolean {
  if (isFrozenOrProcessScoped(ts, expr)) return false;
  const inner = unwrapParens(ts, expr);
  if (ts.isNewExpression(inner) && ts.isIdentifier(inner.expression) && MUTABLE_COLLECTION_CTORS.has(inner.expression.text)) {
    return true;
  }
  if (ts.isArrayLiteralExpression(inner) || ts.isObjectLiteralExpression(inner)) return true;
  return false;
}

function isAssignmentOperator(ts: typeof TS, kind: TS.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function rootIdentifierOfAccess(ts: typeof TS, expr: TS.Expression): string | undefined {
  let cur: TS.Expression = unwrapParens(ts, expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = unwrapParens(ts, cur.expression);
  }
  return ts.isIdentifier(cur) ? cur.text : undefined;
}

function collectBindingNames(ts: typeof TS, name: TS.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(ts, el.name, out);
    }
  }
}

function innerBlockDeclarations(ts: typeof TS, block: TS.Block, into: Set<string>): void {
  for (const stmt of block.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(ts, decl.name, into);
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name !== undefined) {
      into.add(stmt.name.text);
    }
  }
}

function findMutatedBindings(ts: typeof TS, sf: TS.SourceFile, candidates: ReadonlySet<string>): Set<string> {
  const mutated = new Set<string>();
  if (candidates.size === 0) return mutated;

  const isActiveCandidate = (name: string, shadowed: ReadonlySet<string>): boolean =>
    candidates.has(name) && !shadowed.has(name);

  const walk = (node: TS.Node, shadowed: ReadonlySet<string>): void => {
    let nextShadowed = shadowed;
    if (ts.isFunctionLike(node)) {
      const local = new Set(shadowed);
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name !== undefined) {
        local.add(node.name.text);
      }
      for (const param of node.parameters) collectBindingNames(ts, param.name, local);
      if ("body" in node && node.body !== undefined && ts.isBlock(node.body)) innerBlockDeclarations(ts, node.body, local);
      nextShadowed = local;
    } else if (ts.isBlock(node) && node.parent !== undefined && !ts.isFunctionLike(node.parent)) {
      const local = new Set(shadowed);
      innerBlockDeclarations(ts, node, local);
      nextShadowed = local;
    } else if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
      const local = new Set(shadowed);
      collectBindingNames(ts, node.variableDeclaration.name, local);
      nextShadowed = local;
    } else if ((ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) && node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
      const local = new Set(shadowed);
      for (const decl of node.initializer.declarations) collectBindingNames(ts, decl.name, local);
      nextShadowed = local;
    }

    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && MUTATING_METHODS.has(node.expression.name.text)) {
        const target = unwrapParens(ts, node.expression.expression);
        if (ts.isIdentifier(target) && isActiveCandidate(target.text, nextShadowed)) mutated.add(target.text);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Object" &&
        node.expression.name.text === "assign" &&
        node.arguments.length > 0
      ) {
        const first = unwrapParens(ts, node.arguments[0]!);
        if (ts.isIdentifier(first) && isActiveCandidate(first.text, nextShadowed)) mutated.add(first.text);
      }
    } else if (ts.isBinaryExpression(node) && isAssignmentOperator(ts, node.operatorToken.kind)) {
      if (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) {
        const rootName = rootIdentifierOfAccess(ts, node.left);
        if (rootName !== undefined && isActiveCandidate(rootName, nextShadowed)) mutated.add(rootName);
      }
    } else if (ts.isDeleteExpression(node)) {
      const rootName = rootIdentifierOfAccess(ts, node.expression);
      if (rootName !== undefined && isActiveCandidate(rootName, nextShadowed)) mutated.add(rootName);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      (ts.isPropertyAccessExpression(node.operand) || ts.isElementAccessExpression(node.operand))
    ) {
      const rootName = rootIdentifierOfAccess(ts, node.operand);
      if (rootName !== undefined && isActiveCandidate(rootName, nextShadowed)) mutated.add(rootName);
    }
    ts.forEachChild(node, (child) => walk(child, nextShadowed));
  };
  walk(sf, new Set());
  return mutated;
}

/**
 * Top-level mutable module state binding names in a source file.
 * Counts top-level `let`/`var` bindings and any top-level `const` store
 * (`Map`/`Set`/`WeakMap`/`WeakSet`, array, or object literal outside
 * `Object.freeze`, `perProcess`, or `as const`) that the file mutates —
 * regardless of casing (`CACHED_PROVIDERS` and `hooksByRoot` alike).
 * Returns an empty set when the optional `typescript` dependency is absent.
 */
export function moduleLevelMutableStores(
  file: string,
  text: string,
  tsOverride?: typeof TS | null,
): Set<string> {
  const stores = new Set<string>();
  if (!isDefaultLanguageFile(file) || text.trim() === "") return stores;
  const ts = tsOverride === undefined ? tryTypescript() : tsOverride ?? undefined;
  if (ts === undefined) return stores;
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const candidates = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isLet = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0;
    const isVar = !isLet && (stmt.declarationList.flags & ts.NodeFlags.Const) === 0;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      if (isLet || isVar) {
        stores.add(name);
      } else if (decl.initializer !== undefined && isCandidateStoreInitializer(ts, decl.initializer)) {
        candidates.add(name);
      }
    }
  }
  for (const name of findMutatedBindings(ts, sf, candidates)) stores.add(name);
  return stores;
}

export interface FileHealthOptions {
  /** Map from renamed new relative path -> previous relative path at base revision. */
  renames?: ReadonlyMap<string, string>;
  /** Fallback reader for a file's text at the base revision (used for renamed source paths not already in `baseOverrides`). */
  readBaseFile?: (path: string) => string | null;
  /** Optional compiler override for tests (`null` simulates missing optional `typescript` dependency). */
  tsOverride?: typeof TS | null;
}

function nonEmptyLineSet(text: string): Set<string> {
  const set = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") set.add(trimmed);
  }
  return set;
}

/**
 * Pair unstaged plain-`mv` moves (a file deleted on disk whose base text is in
 * `baseOverrides` alongside an untracked new file with matching or >=80%
 * overlapping non-empty lines) so local unstaged moves never report false bloat.
 */
function inferUnstagedRenames(
  root: string,
  changedFiles: readonly string[],
  baseOverrides: ReadonlyMap<string, string | null>,
  knownRenames: ReadonlyMap<string, string>,
): Map<string, string> {
  const paired = new Map<string, string>(knownRenames);
  const deletedBase: { path: string; text: string; lines: Set<string> }[] = [];
  const addedDisk: { path: string; text: string }[] = [];

  for (const rawFile of [...new Set(changedFiles)]) {
    const file = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    const baseText = baseOverrides.get(file) ?? baseOverrides.get(rawFile) ?? null;
    const onDisk = existsSync(join(root, file));
    if (baseText !== null && !onDisk) {
      deletedBase.push({ path: file, text: baseText, lines: nonEmptyLineSet(baseText) });
    } else if (baseText === null && onDisk && !paired.has(file)) {
      try {
        addedDisk.push({ path: file, text: readFileSync(join(root, file), "utf8") });
      } catch {
        // Skip unreadable file.
      }
    }
  }
  if (deletedBase.length === 0 || addedDisk.length === 0) return paired;

  const usedOld = new Set<string>(paired.values());
  for (const added of addedDisk) {
    const addedLines = nonEmptyLineSet(added.text);
    if (addedLines.size === 0) continue;
    let bestPath: string | undefined;
    let bestScore = 0;
    for (const del of deletedBase) {
      if (usedOld.has(del.path)) continue;
      if (del.text === added.text) {
        bestPath = del.path;
        bestScore = 1;
        break;
      }
      const denom = Math.max(del.lines.size, addedLines.size);
      if (denom === 0) continue;
      let shared = 0;
      for (const l of addedLines) if (del.lines.has(l)) shared++;
      const score = shared / denom;
      if (score >= 0.8 && score > bestScore) {
        bestScore = score;
        bestPath = del.path;
      }
    }
    if (bestPath !== undefined) {
      paired.set(added.path, bestPath);
      usedOld.add(bestPath);
    }
  }
  return paired;
}

/**
 * Compute intra-component file-bloat and mutable module-state deltas over
 * `changedFiles` using the project's canonical ignore config and already-fetched
 * `baseOverrides` (handling both git-detected and unstaged plain-`mv` renames).
 */
export function computeFileHealthDelta(
  root: string,
  changedFiles: readonly string[],
  baseOverrides: ReadonlyMap<string, string | null>,
  options: FileHealthOptions = {},
): { fileBloat: FileBloatDelta[]; moduleStateGrowth: ModuleStateDelta[] } {
  const fileBloat: FileBloatDelta[] = [];
  const moduleStateGrowth: ModuleStateDelta[] = [];
  const config = readEnforcementConfig(root);
  const bounds = walkBounds(root, configIgnore(root));
  const languages = config.languages;
  const ts = options.tsOverride === undefined ? tryTypescript() : options.tsOverride ?? undefined;
  const effectiveRenames = inferUnstagedRenames(root, changedFiles, baseOverrides, options.renames ?? new Map());

  for (const rawFile of [...new Set(changedFiles)]) {
    const file = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    if (file.startsWith(".coherence/") || file.endsWith(".spec.md") || file.endsWith(".practice.md")) continue;
    if (exclusionOf(file, bounds) !== undefined || isTest(file, config.testFolders) || !languages.some((l) => isSourceFile(file, l))) continue;
    const full = join(root, file);
    if (!existsSync(full)) continue;
    let headText: string;
    try {
      headText = readFileSync(full, "utf8");
    } catch {
      continue;
    }

    const basePath = effectiveRenames.get(file) ?? file;
    let baseText: string | null =
      baseOverrides.has(basePath)
        ? (baseOverrides.get(basePath) ?? null)
        : baseOverrides.has(rawFile)
          ? (baseOverrides.get(rawFile) ?? null)
          : null;
    if (baseText === null && basePath !== file && options.readBaseFile !== undefined) {
      baseText = options.readBaseFile(basePath);
    }

    const beforeLines = countFileLines(baseText);
    const afterLines = countFileLines(headText);
    const lineGrowth = afterLines - beforeLines;
    if (
      afterLines >= FILE_BLOAT_LINE_CEILING &&
      (lineGrowth >= FILE_BLOAT_MIN_GROWTH || (beforeLines < FILE_BLOAT_LINE_CEILING && lineGrowth >= FILE_BLOAT_CROSSING_MIN_GROWTH))
    ) {
      fileBloat.push({ file, beforeLines, afterLines });
    }

    if (ts !== undefined) {
      const headStores = moduleLevelMutableStores(file, headText, ts);
      const baseStores = baseText === null ? new Set<string>() : moduleLevelMutableStores(basePath, baseText, ts);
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
  }

  fileBloat.sort((a, b) => (b.afterLines - b.beforeLines) - (a.afterLines - a.beforeLines) || b.afterLines - a.afterLines || a.file.localeCompare(b.file));
  moduleStateGrowth.sort((a, b) => b.addedNames.length - a.addedNames.length || b.afterStores - a.afterStores || a.file.localeCompare(b.file));
  return { fileBloat, moduleStateGrowth };
}
