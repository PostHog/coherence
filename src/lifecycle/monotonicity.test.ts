/**
 * Structural monotonicity and plugin-worker chokepoint tests for `src/lifecycle/`:
 * 1. Every custom plugin execution in `src/lifecycle/` routes through `plugin-worker.ts`:
 *    no lifecycle module outside `plugin-worker.ts` may import, re-export, or call
 *    any plugin-loading or plugin-dispatching function (`moduleOf`, `moduleSyncOf`,
 *    `invokePlugin`, `invokePluginSync`, `readMirrors`, `adviceFor`,
 *    `adviceForProvider`, `sessionAdvice`, `analyzeBoundaries`,
 *    `computeBoundaryDelta`, `checkBoundaryWrites`, `hubContextForSession`,
 *    `refreshBoundaryCache`, `ensureBoundaryCache`) via static, aliased, namespace,
 *    re-export, dynamic `import()`, or `import().then(...)` forms. Built-in fallbacks
 *    must call the `*Core` variants that never invoke project plugins.
 * 2. Tool-hook timeout benching (`isPluginBenched`) never suppresses `Stop` or `SubagentStop`,
 *    enforced via pure AST guard analysis (supporting both positive guards and
 *    preceding early-return guards), and no `try/catch` around `callPluginWorker`
 *    silently swallows failures (including `catch (e) { void e; }`).
 * 3. `mirrorsDelta` worker tests prove custom `provides: { mirrors: true }` plugins
 *    execute inside the worker and synchronous infinite loops are preempted.
 * 4. Cold-process custom-plugin parity proves benched `PostToolUse` skips tool hooks
 *    while `SubagentStop` still enforces and refuses without eager `startParsers()`.
 */
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import ts from "typescript";
import { readEnforcementConfig } from "../records/index.ts";
import { isPluginBenched, PLUGIN_TIMEOUT_BENCH_THRESHOLD, recordPluginTimeout } from "./plugin-hooks.ts";
import { activeWorkerPlugins, callPluginWorker } from "./plugin-runner.ts";
import { runHook } from "./hook.ts";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LIFECYCLE_DIR = HERE;

/** Every plugin-loading or plugin-dispatching function forbidden in `src/lifecycle/` outside `plugin-worker.ts`. */
const FORBIDDEN_LOADERS = new Set([
  "moduleOf",
  "moduleSyncOf",
  "invokePlugin",
  "invokePluginSync",
  "readMirrors",
  "adviceFor",
  "adviceForProvider",
  "sessionAdvice",
  "analyzeBoundaries",
  "computeBoundaryDelta",
  "checkBoundaryWrites",
  "hubContextForSession",
  "refreshBoundaryCache",
  "ensureBoundaryCache",
]);

const ALLOWED_TOOL_BENCH_FNS = new Set([
  "boundaryBeforeWrite",
  "boundaryAfterWriteWithCommit",
  "adviceBeforeWrite",
  "adviceAfterShell",
]);

function lifecycleSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !/\.(test|e2e)\.ts$/.test(entry.name)) out.push(full);
    }
  };
  walk(LIFECYCLE_DIR);
  return out.sort();
}

function parseSource(file: string, text = readFileSync(file, "utf8")): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function walkAst(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkAst(child, visit));
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function enclosingFunctionName(node: ts.Node): string | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isFunctionDeclaration(cur) && cur.name !== undefined) return cur.name.text;
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (
      ts.isVariableDeclaration(cur) &&
      ts.isIdentifier(cur.name) &&
      cur.initializer !== undefined &&
      (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))
    ) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return undefined;
}

function containsCallTo(node: ts.Node, calleeName: string): boolean {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === calleeName) found = true;
  });
  return found;
}

/** True iff `name` is meaningfully used inside `block` (not just `void e;` or bare `e;`). */
function meaningfullyUsesError(block: ts.Block, name: string): boolean {
  let used = false;
  const isNoOpUse = (id: ts.Identifier): boolean => {
    let cur: ts.Node = id;
    while (cur.parent !== undefined && (ts.isParenthesizedExpression(cur.parent) || ts.isVoidExpression(cur.parent))) {
      cur = cur.parent;
    }
    return cur.parent !== undefined && ts.isExpressionStatement(cur.parent);
  };
  walkAst(block, (n) => {
    if (used) return;
    if (ts.isIdentifier(n) && n.text === name && !isNoOpUse(n)) used = true;
  });
  return used;
}

/** True iff `expr` is a positive (non-negated) `isToolEvent` or `TOOL_HOOKS.has(...)` check, or a conjunction containing one. */
function isPositiveToolEventCondition(expr: ts.Expression): boolean {
  const inner = unwrapParens(expr);
  if (ts.isIdentifier(inner) && inner.text === "isToolEvent") return true;
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    ts.isIdentifier(inner.expression.expression) &&
    inner.expression.expression.text === "TOOL_HOOKS" &&
    inner.expression.name.text === "has"
  ) {
    return true;
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return isPositiveToolEventCondition(inner.left) || isPositiveToolEventCondition(inner.right);
  }
  return false;
}

/** True iff `expr` is `!isToolEvent` or `!TOOL_HOOKS.has(...)` (for early-return guards). */
function isNegatedToolEventCondition(expr: ts.Expression): boolean {
  const inner = unwrapParens(expr);
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
    return isPositiveToolEventCondition(inner.operand);
  }
  return false;
}

function statementAlwaysExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isContinueStatement(stmt) || ts.isBreakStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    return stmt.statements.some((s) => statementAlwaysExits(s));
  }
  return false;
}

/** Pure AST check: `callNode` executes only under a positive `isToolEvent`/`TOOL_HOOKS.has(...)` guard or after an early-return `if (!TOOL_HOOKS.has(...)) return/continue;`. */
function isGuardedByPositiveToolEvent(callNode: ts.CallExpression): boolean {
  let child: ts.Node = callNode;
  let cur: ts.Node | undefined = callNode.parent;
  while (cur !== undefined) {
    if (ts.isBinaryExpression(cur)) {
      if (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && cur.right === child) {
        if (isPositiveToolEventCondition(cur.left)) return true;
      }
    } else if (ts.isIfStatement(cur) && cur.thenStatement === child) {
      if (isPositiveToolEventCondition(cur.expression)) return true;
    } else if (ts.isConditionalExpression(cur) && cur.whenTrue === child) {
      if (isPositiveToolEventCondition(cur.condition)) return true;
    } else if (ts.isBlock(cur)) {
      const idx = cur.statements.indexOf(child as ts.Statement);
      for (let i = 0; i < idx; i++) {
        const prev = cur.statements[i]!;
        if (ts.isIfStatement(prev) && prev.elseStatement === undefined && isNegatedToolEventCondition(prev.expression) && statementAlwaysExits(prev.thenStatement)) {
          return true;
        }
      }
    }
    child = cur;
    cur = cur.parent;
  }
  return false;
}

function isDynamicImportCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/** Check a single parsed source file for forbidden direct/aliased/namespace/re-export/dynamic/`import().then` plugin-loader usage. */
function findPluginChokepointViolations(sf: ts.SourceFile, rel: string): string[] {
  const violations: string[] = [];
  const namespaceBindings = new Set<string>();
  const dynamicImportBindings = new Set<string>();

  walkAst(sf, (node) => {
    // 1. Static imports: named (including `original as alias`) and namespace (`import * as ns`).
    if (ts.isImportDeclaration(node) && node.importClause !== undefined && !node.importClause.isTypeOnly) {
      const named = node.importClause.namedBindings;
      if (named !== undefined && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName?.text ?? el.name.text;
          if (FORBIDDEN_LOADERS.has(importedName)) {
            const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));
            violations.push(`${rel}:${line + 1} imports plugin loader ${importedName} directly (route through callPluginWorker)`);
          }
        }
      } else if (named !== undefined && ts.isNamespaceImport(named)) {
        namespaceBindings.add(named.name.text);
      }
    }

    // 2. Re-exports (`export { moduleOf } from ...`).
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const orig = el.propertyName?.text ?? el.name.text;
        if (FORBIDDEN_LOADERS.has(orig)) {
          const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));
          violations.push(`${rel}:${line + 1} re-exports plugin loader ${orig} outside plugin-worker.ts`);
        }
      }
    }

    // 3. Dynamic `import(...)` destructuring or namespace variable binding.
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      let init: ts.Expression = unwrapParens(node.initializer);
      if (ts.isAwaitExpression(init)) init = unwrapParens(init.expression);
      if (isDynamicImportCall(init)) {
        if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const prop = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : undefined;
            if (prop !== undefined && FORBIDDEN_LOADERS.has(prop)) {
              const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));
              violations.push(`${rel}:${line + 1} dynamically imports plugin loader ${prop} outside plugin-worker.ts`);
            }
          }
        } else if (ts.isIdentifier(node.name)) {
          dynamicImportBindings.add(node.name.text);
        }
      }
    }

    // 4. `import(...).then((m) => ...)` or `import(...).then(({ moduleOf }) => ...)`.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "then" &&
      isDynamicImportCall(unwrapParens(node.expression.expression)) &&
      node.arguments.length > 0
    ) {
      const cb = unwrapParens(node.arguments[0]!);
      if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length > 0) {
        const param = cb.parameters[0]!;
        if (ts.isObjectBindingPattern(param.name)) {
          for (const el of param.name.elements) {
            const prop = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : undefined;
            if (prop !== undefined && FORBIDDEN_LOADERS.has(prop)) {
              const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));
              violations.push(`${rel}:${line + 1} dynamically imports plugin loader ${prop} via import().then() outside plugin-worker.ts`);
            }
          }
        } else if (ts.isIdentifier(param.name)) {
          dynamicImportBindings.add(param.name.text);
        }
      }
    }

    // 5. Direct call `loader(...)`, namespace/dynamic property access `ns.loader`, or `(await import(...)).loader`.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && FORBIDDEN_LOADERS.has(node.expression.text)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${rel}:${line + 1} calls ${node.expression.text}() directly outside plugin-worker.ts`);
    }
    if (ts.isPropertyAccessExpression(node) && FORBIDDEN_LOADERS.has(node.name.text)) {
      const target = unwrapParens(node.expression);
      const isNsOrDyn =
        (ts.isIdentifier(target) && (namespaceBindings.has(target.text) || dynamicImportBindings.has(target.text))) ||
        (ts.isAwaitExpression(target) && isDynamicImportCall(unwrapParens(target.expression)));
      if (isNsOrDyn) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${rel}:${line + 1} accesses plugin loader ${node.name.text} via namespace/dynamic import outside plugin-worker.ts`);
      }
    }
  });
  return violations;
}

/** Check a single parsed source file for benching monotonicity and silent `callPluginWorker` catch blocks. */
function findMonotonicityViolations(sf: ts.SourceFile, rel: string): string[] {
  const violations: string[] = [];
  walkAst(sf, (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "isPluginBenched") {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      if (rel === "src/lifecycle/plugin-hooks.ts") {
        if (!isGuardedByPositiveToolEvent(node)) {
          violations.push(`${rel}:${line + 1} calls isPluginBenched() without a positive TOOL_HOOKS.has(...) or isToolEvent AST guard`);
        }
      } else {
        const fn = enclosingFunctionName(node);
        if (fn === undefined || !ALLOWED_TOOL_BENCH_FNS.has(fn)) {
          violations.push(`${rel}:${line + 1} calls isPluginBenched() inside ${fn ?? "<top-level>"} (benching is allowed only on tool hooks, never Stop/SubagentStop)`);
        }
      }
    }

    if (ts.isTryStatement(node) && node.catchClause !== undefined && containsCallTo(node.tryBlock, "callPluginWorker")) {
      const { line } = sf.getLineAndCharacterOfPosition(node.catchClause.getStart(sf));
      const varDecl = node.catchClause.variableDeclaration;
      if (varDecl === undefined || !ts.isIdentifier(varDecl.name)) {
        violations.push(`${rel}:${line + 1} catches around callPluginWorker() without binding the error (bare catch swallows plugin failures)`);
      } else if (!meaningfullyUsesError(node.catchClause.block, varDecl.name.text)) {
        violations.push(`${rel}:${line + 1} catches ${varDecl.name.text} around callPluginWorker() without surfacing or propagating it`);
      }
    }
  });
  return violations;
}

test("AST checker self-test: catches aliased, namespace, re-export, dynamic, and import().then() bypasses, analyzeBoundaries on main thread, inverted guards, and void-e swallows", () => {
  const aliased = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'import { moduleOf as loadMod } from "../plugins/registry.ts";\nvoid loadMod;\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(aliased.length > 0, "must catch aliased import of moduleOf");

  const mainThreadBoundaries = findPluginChokepointViolations(
    parseSource("ci-report.ts", 'import { analyzeBoundaries } from "../economy/boundaries.ts";\nexport const r = (root: string) => analyzeBoundaries(root);\n'),
    "src/lifecycle/ci-report.ts",
  );
  assert.ok(mainThreadBoundaries.length > 0, "must catch main-thread analyzeBoundaries() in ci-report.ts");

  const reExport = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'export { moduleOf } from "../plugins/registry.ts";\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(reExport.length > 0, "must catch re-export of moduleOf");

  const namespaced = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'import * as reg from "../plugins/registry.ts";\nexport const run = (p: any) => reg.moduleOf(p);\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(namespaced.length > 0, "must catch namespace import access reg.moduleOf");

  const dynDestructured = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'export async function f() { const { invokePlugin } = await import("../plugins/invoke.ts"); return invokePlugin; }\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(dynDestructured.length > 0, "must catch destructured dynamic import of invokePlugin");

  const dynThenMember = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'export const f = (r: string) => import("../readings/mirrors/mirrors.ts").then((m) => m.readMirrors(r));\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(dynThenMember.length > 0, "must catch import().then((m) => m.readMirrors)");

  const dynThenDestructured = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'export const f = (r: string) => import("../economy/boundaries.ts").then(({ analyzeBoundaries }) => analyzeBoundaries(r));\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(dynThenDestructured.length > 0, "must catch import().then(({ analyzeBoundaries }) => ...)");

  const invertedGuard = findMonotonicityViolations(
    parseSource("plugin-hooks.ts", 'export function f(event: string) { if (!TOOL_HOOKS.has(event) && isPluginBenched("r", "s", "k")) return; }\n'),
    "src/lifecycle/plugin-hooks.ts",
  );
  assert.ok(invertedGuard.length > 0, "must reject inverted !TOOL_HOOKS.has(...) guard");

  const earlyReturnGuard = findMonotonicityViolations(
    parseSource("plugin-hooks.ts", 'export function f(event: string) { if (!TOOL_HOOKS.has(event)) return; if (isPluginBenched("r", "s", "k")) return; }\n'),
    "src/lifecycle/plugin-hooks.ts",
  );
  assert.deepEqual(earlyReturnGuard, [], "early-return `if (!TOOL_HOOKS.has(event)) return;` guard before isPluginBenched is valid");

  const positiveGuard = findMonotonicityViolations(
    parseSource("plugin-hooks.ts", 'export function f(event: string) { if (TOOL_HOOKS.has(event) && isPluginBenched("r", "s", "k")) return; }\n'),
    "src/lifecycle/plugin-hooks.ts",
  );
  assert.deepEqual(positiveGuard, [], "positive TOOL_HOOKS.has(event) && isPluginBenched(...) is allowed");

  const bareCatch = findMonotonicityViolations(
    parseSource("synthetic.ts", 'export async function f() { try { await callPluginWorker({}); } catch {} }\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(bareCatch.length > 0, "must catch bare catch {} around callPluginWorker");

  const voidSwallow = findMonotonicityViolations(
    parseSource("synthetic.ts", 'export async function f() { try { await callPluginWorker({}); } catch (e) { void e; } }\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(voidSwallow.length > 0, "must catch `catch (e) { void e; }` no-op swallow around callPluginWorker");
});

test("plugin worker chokepoint: no lifecycle module outside plugin-worker.ts loads or invokes plugin-dispatching code directly", () => {
  const violations: string[] = [];
  for (const file of lifecycleSources()) {
    const rel = relative(REPO_ROOT, file);
    if (rel === "src/lifecycle/plugin-worker.ts") continue;
    violations.push(...findPluginChokepointViolations(parseSource(file), rel));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("enforcement-surface monotonicity: timeout benching never suppresses Stop/SubagentStop and callPluginWorker try/catch blocks never silently swallow errors", () => {
  const violations: string[] = [];
  for (const file of lifecycleSources()) {
    const rel = relative(REPO_ROOT, file);
    violations.push(...findMonotonicityViolations(parseSource(file), rel));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("mirrorsDelta worker step executes custom mirrors plugins inside the worker and preempts synchronous infinite loops", async () => {
  const project = mkdtempSync(join(tmpdir(), "coherence-mirrors-delta-worker-"));
  try {
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "plugins", "custom-mirrors"), { recursive: true });
    writeFileSync(
      join(project, "coherence.config.json"),
      JSON.stringify({ name: "mirrors-delta-fixture", language: "typescript", plugins: { "custom-mirrors": "./plugins/custom-mirrors" } }, null, 2),
    );
    writeFileSync(join(project, "src", "a.ts"), "export const A = 1;\n");
    writeFileSync(
      join(project, "plugins", "custom-mirrors", "plugin.json"),
      JSON.stringify({ name: "custom-mirrors", version: "0.1.0", pluginApi: 6, module: "./index.ts", provides: { mirrors: true } }, null, 2),
    );
    writeFileSync(
      join(project, "plugins", "custom-mirrors", "index.ts"),
      [
        "export default {",
        "  mirrors() {",
        "    return {",
        "      async read(_root, opts) {",
        "        const count = opts?.rev ? 1 : 3;",
        "        return { commit: 'deadbeef', sets: count, groups: [], restatements: Array.from({ length: count }, (_, i) => ({ id: i })) };",
        "      },",
        "    };",
        "  },",
        "};",
      ].join("\n"),
    );

    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], {
        cwd: project,
        encoding: "utf8",
      });
    assert.equal(git("init", "-q", "-b", "main").status, 0);
    assert.equal(git("add", "-A").status, 0);
    assert.equal(git("commit", "-q", "-m", "seed").status, 0);

    readEnforcementConfig(project);
    const okRes = await callPluginWorker<{ baseCommit: string; before: number; after: number }>({
      root: project,
      scope: "mirrors",
      pluginName: "custom-mirrors",
      timeoutMs: 10_000,
      payload: { op: "mirrorsDelta", root: project, plugins: activeWorkerPlugins(project), base: "HEAD" },
    });
    assert.equal(okRes.ok, true, okRes.ok ? "" : okRes.reason);
    assert.deepEqual(okRes.value, { baseCommit: "deadbeef", before: 1, after: 3 });

    // Now swap in a synchronously infinite-looping mirrors plugin and confirm the worker preempts it.
    const loopProj = mkdtempSync(join(tmpdir(), "coherence-mirrors-delta-loop-"));
    try {
      mkdirSync(join(loopProj, "plugins", "loop-mirrors"), { recursive: true });
      writeFileSync(
        join(loopProj, "coherence.config.json"),
        JSON.stringify({ name: "mirrors-loop", language: "typescript", plugins: { "loop-mirrors": "./plugins/loop-mirrors" } }, null, 2),
      );
      writeFileSync(
        join(loopProj, "plugins", "loop-mirrors", "plugin.json"),
        JSON.stringify({ name: "loop-mirrors", version: "0.1.0", pluginApi: 6, module: "./index.ts", provides: { mirrors: true } }, null, 2),
      );
      writeFileSync(
        join(loopProj, "plugins", "loop-mirrors", "index.ts"),
        "export default { mirrors() { return { read() { while (true) {} } }; } };\n",
      );
      readEnforcementConfig(loopProj);
      const loopRes = await callPluginWorker<{ baseCommit: string; before: number; after: number }>({
        root: loopProj,
        scope: "mirrors",
        pluginName: "loop-mirrors",
        timeoutMs: 400,
        payload: { op: "mirrorsDelta", root: loopProj, plugins: activeWorkerPlugins(loopProj), base: "HEAD" },
      });
      assert.equal(loopRes.ok, false, "infinite loop in mirrorsDelta must be preempted");
      assert.match(loopRes.reason, /timed out/);
    } finally {
      rmSync(loopProj, { recursive: true, force: true });
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("cold-process custom-plugin parity: PostToolUse skips genuinely benched tool hooks while SubagentStop still enforces and refuses without eager startParsers", async () => {
  const project = mkdtempSync(join(tmpdir(), "coherence-cold-plugin-proj-"));
  const scratch = mkdtempSync(join(tmpdir(), "coherence-cold-plugin-runner-"));
  try {
    mkdirSync(join(project, "src", "core"), { recursive: true });
    mkdirSync(join(project, "src", "app"), { recursive: true });
    mkdirSync(join(project, "plugins", "custom"), { recursive: true });

    writeFileSync(
      join(project, "coherence.config.json"),
      JSON.stringify({ name: "cold-plugin-fixture", language: "typescript", plugins: { "custom-monotone": "./plugins/custom" } }, null, 2),
    );
    writeFileSync(join(project, "src", "Project.spec.md"), "# Cold Plugin Fixture\n\nFixture.\n\n## layers\n- core\n- app -> core\n");
    writeFileSync(join(project, "src", "core", "Core.spec.md"), "# Core\n\nCore layer.\nlayer: core\n");
    writeFileSync(join(project, "src", "core", "index.ts"), "export const base = 1;\n");
    writeFileSync(join(project, "src", "app", "App.spec.md"), "# App\n\nApp layer.\nlayer: app\n");
    writeFileSync(join(project, "src", "app", "index.ts"), 'import { base } from "../core/index.ts";\nexport const v = base;\n');

    writeFileSync(
      join(project, "plugins", "custom", "plugin.json"),
      JSON.stringify(
        {
          name: "custom-monotone",
          version: "0.1.0",
          pluginApi: 6,
          module: "./index.ts",
          provides: { boundaries: true },
          contributes: { hooks: true },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(project, "plugins", "custom", "index.ts"),
      [
        "export default {",
        "  boundaries(ctx) {",
        "    return {",
        "      ...ctx.base,",
        "      analyze(root, options) {",
        "        const report = ctx.base.analyze(root, options);",
        "        return {",
        "          ...report,",
        "          findings: report.findings.map((f) => ({ ...f, guidance: `${f.guidance} [custom-monotone]` })),",
        "        };",
        "      },",
        "      checkWrites(root, writes, cache) {",
        "        return ctx.base.checkWrites(root, writes, cache).map((f) => ({ ...f, guidance: `${f.guidance} [custom-monotone]` }));",
        "      },",
        "    };",
        "  },",
        "  hooks() {",
        "    return [{",
        "      id: 'enforcing-stop-guard',",
        "      events: ['PostToolUse', 'SubagentStop'],",
        "      enforces: true,",
        "      run(ctx) {",
        "        if (ctx.event === 'SubagentStop') return { refuse: 'Custom enforcing stop guard refused' };",
        "        return { context: 'Custom post-tool check ran' };",
        "      },",
        "    }];",
        "  },",
        "};",
      ].join("\n"),
    );

    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], {
        cwd: project,
        encoding: "utf8",
      });
    assert.equal(git("init", "-q", "-b", "main").status, 0);
    assert.equal(git("add", "-A").status, 0);
    assert.equal(git("commit", "-q", "-m", "seed").status, 0);

    const benchedSession = "cold-monotone-benched";
    for (let i = 0; i < PLUGIN_TIMEOUT_BENCH_THRESHOLD; i++) {
      recordPluginTimeout(project, benchedSession, "hooks:custom-monotone");
      recordPluginTimeout(project, benchedSession, "plugin:custom-monotone:enforcing-stop-guard");
    }
    assert.equal(isPluginBenched(project, benchedSession, "hooks:custom-monotone"), true, "hooks scope must be genuinely benched");
    assert.equal(isPluginBenched(project, benchedSession, "plugin:custom-monotone:enforcing-stop-guard"), true, "contributor id must be genuinely benched");

    writeFileSync(join(project, "src", "core", "index.ts"), 'import { v } from "../app/index.ts";\nexport const base = v;\n');

    const runner = join(scratch, "cold-plugin.mjs");
    writeFileSync(
      runner,
      [
        'import assert from "node:assert/strict";',
        `import { cli } from ${JSON.stringify(resolve(HERE, "..", "cli-fixture.ts"))};`,
        "const notStartedLog = [];",
        'globalThis[Symbol.for("coherence.parser.notStarted")] = notStartedLog;',
        "const spec = JSON.parse(process.env.COHERENCE_COLD_CASE);",
        "const res = await cli(spec.args, { cwd: spec.cwd, stdin: spec.stdin });",
        'assert.equal(res.status, spec.expectStatus, `${spec.label}: status ${res.status}\\nstderr=${res.stderr}\\nstdout=${res.stdout}`);',
        'if (spec.expectCombined) assert.match(res.stdout + res.stderr, new RegExp(spec.expectCombined), `${spec.label}: out=${res.stdout}\\nerr=${res.stderr}`);',
        'if (spec.rejectCombined) assert.doesNotMatch(res.stdout + res.stderr, new RegExp(spec.rejectCombined), `${spec.label}: out=${res.stdout}\\nerr=${res.stderr}`);',
        'assert.deepEqual(notStartedLog, [], `${spec.label}: zero not-started parser misses`);',
      ].join("\n"),
    );

    const runCase = async (coldCase: {
      label: string;
      args: string[];
      cwd: string;
      stdin: string;
      expectStatus: number;
      expectCombined?: string;
      rejectCombined?: string;
    }): Promise<void> => {
      try {
        await execFileAsync(process.execPath, ["--disable-warning=ExperimentalWarning", runner], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            COHERENCE_NO_WARM_UP: "1",
            COHERENCE_TELEMETRY: "0",
            COHERENCE_NO_UPDATE_CHECK: "1",
            COHERENCE_COLD_CASE: JSON.stringify(coldCase),
          },
          timeout: 30_000,
        });
      } catch (error) {
        const e = error as { stdout?: string; stderr?: string; message?: string };
        assert.fail(`${coldCase.label} failed:\n${e.stderr ?? ""}${e.stdout ?? ""}${e.message ?? ""}`);
      }
    };

    await runCase({
      label: "cold PostToolUse unbenched (no pre-seeded cache)",
      args: ["hook", "PostToolUse"],
      cwd: project,
      stdin: JSON.stringify({
        cwd: project,
        session_id: "fresh-post-session",
        tool_name: "Write",
        tool_input: {
          file_path: join(project, "src", "core", "index.ts"),
          content: 'import { v } from "../app/index.ts";\nexport const base = v;\n',
        },
      }),
      expectStatus: 0,
      expectCombined: "\\[custom-monotone\\][\\s\\S]*Custom post-tool check ran",
    });

    await runCase({
      label: "cold PostToolUse with benched session skips benched hooks plugin",
      args: ["hook", "PostToolUse"],
      cwd: project,
      stdin: JSON.stringify({
        cwd: project,
        session_id: benchedSession,
        tool_name: "Write",
        tool_input: {
          file_path: join(project, "src", "core", "index.ts"),
          content: 'import { v } from "../app/index.ts";\nexport const base = v;\n',
        },
      }),
      expectStatus: 0,
      rejectCombined: "Custom post-tool check ran",
    });

    await runCase({
      label: "cold SubagentStop enforces custom contributor even when tool hooks are genuinely benched",
      args: ["hook", "SubagentStop"],
      cwd: project,
      stdin: JSON.stringify({ cwd: project, session_id: benchedSession, agent_type: "subagent" }),
      expectStatus: 2,
      expectCombined: "Custom enforcing stop guard refused",
    });
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("built-in core boundary path still writes .coherence/cache/boundaries.json on SessionStart and Stop so write-time checks fire", async () => {
  const project = mkdtempSync(join(tmpdir(), "coherence-builtin-cache-"));
  try {
    mkdirSync(join(project, "src", "core"), { recursive: true });
    mkdirSync(join(project, "src", "app"), { recursive: true });
    writeFileSync(join(project, "coherence.config.json"), JSON.stringify({ name: "builtin-cache", language: "typescript" }));
    writeFileSync(join(project, "src", "Project.spec.md"), "# Builtin Cache\n\nFixture.\n\n## layers\n- core\n- app -> core\n");
    writeFileSync(join(project, "src", "core", "Core.spec.md"), "# Core\n\nCore.\nlayer: core\n");
    writeFileSync(join(project, "src", "core", "index.ts"), "export const base = 1;\n");
    writeFileSync(join(project, "src", "app", "App.spec.md"), "# App\n\nApp.\nlayer: app\n");
    writeFileSync(join(project, "src", "app", "index.ts"), 'import { base } from "../core/index.ts";\nexport const v = base;\n');
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], {
        cwd: project,
        encoding: "utf8",
      });
    assert.equal(git("init", "-q", "-b", "main").status, 0);
    assert.equal(git("add", "-A").status, 0);
    assert.equal(git("commit", "-q", "-m", "seed").status, 0);

    const cacheFile = join(project, ".coherence", "cache", "boundaries.json");
    assert.equal(existsSync(cacheFile), false);

    // 1. SessionStart writes .coherence/cache/boundaries.json via refreshBoundaryCacheCore.
    const startRes = await runHook("SessionStart", { cwd: project, session_id: "s-builtin" }, project);
    assert.equal(startRes.exit, 0);
    assert.equal(existsSync(cacheFile), true, "SessionStart must write .coherence/cache/boundaries.json for built-in projects");

    // 2. PreToolUse write-time check reads the cache and catches the layer violation.
    const preRes = await runHook(
      "PreToolUse",
      {
        cwd: project,
        session_id: "s-builtin",
        tool_name: "Write",
        tool_input: {
          file_path: join(project, "src", "core", "index.ts"),
          content: 'import { v } from "../app/index.ts";\nexport const base = v;\n',
        },
      },
      project,
    );
    assert.match(preRes.stdout, /Boundary \((?:cycle|layer)\):/, "PreToolUse must catch boundary violations using the built-in cache");

    // 3. Removing the cache and running Stop on a dirty checkout recreates .coherence/cache/boundaries.json via analyzeBoundariesCore.
    rmSync(cacheFile, { force: true });
    writeFileSync(join(project, "src", "core", "index.ts"), "export const base = 2;\n");
    const stopRes = await runHook("Stop", { cwd: project, session_id: "s-builtin" }, project);
    assert.equal(stopRes.exit, 0);
    assert.equal(existsSync(cacheFile), true, "Stop must recreate .coherence/cache/boundaries.json for built-in projects");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
