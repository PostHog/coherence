/**
 * Structural monotonicity and plugin-worker chokepoint tests for `src/lifecycle/`:
 * 1. Every custom plugin execution in `src/lifecycle/` routes through `plugin-worker.ts`
 *    (no direct, aliased, namespace, or dynamic import/call of plugin loaders or
 *    plugin-dispatching mirrors/invoke functions outside the worker).
 * 2. Tool-hook timeout benching (`isPluginBenched`) never suppresses `Stop` or `SubagentStop`,
 *    enforced via pure AST guard analysis (no regexes), and no `try/catch` around
 *    `callPluginWorker` silently swallows plugin failures.
 * 3. Self-tests prove the AST checkers catch aliased imports, namespace imports,
 *    dynamic imports, inverted guards (`!TOOL_HOOKS.has(...)`), and bare `catch {}`.
 * 4. Cold-process custom-plugin parity: running `PostToolUse` (both unbenched with no cache,
 *    and genuinely benched via `recordPluginTimeout`) and `SubagentStop` (with the same
 *    pre-benched session) in fresh processes without eager parser startup produces zero
 *    `COHERENCE_PARSERS_NOT_STARTED` misses, skips benched tool hooks, and still refuses
 *    at `SubagentStop`.
 */
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import ts from "typescript";
import { isPluginBenched, PLUGIN_TIMEOUT_BENCH_THRESHOLD, recordPluginTimeout } from "./plugin-hooks.ts";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LIFECYCLE_DIR = HERE;

/** Real exported plugin-executing loaders/dispatchers forbidden in `src/lifecycle/` outside `plugin-worker.ts`. */
const FORBIDDEN_LOADERS = new Set([
  "moduleOf",
  "moduleSyncOf",
  "invokePlugin",
  "invokePluginSync",
  "readMirrors",
  "adviceFor",
  "adviceForProvider",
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

function referencesIdentifier(node: ts.Node, name: string): boolean {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === name) found = true;
  });
  return found;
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

/** Pure AST check: `callNode` must execute only when a positive `isToolEvent` or `TOOL_HOOKS.has(...)` guard holds. */
function isGuardedByPositiveToolEvent(callNode: ts.CallExpression): boolean {
  let child: ts.Node = callNode;
  let cur: ts.Node | undefined = callNode.parent;
  while (cur !== undefined) {
    // Negating or inverting the call expression itself breaks any positive conjunction guard inside it.
    if (ts.isBinaryExpression(cur)) {
      if (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && cur.right === child) {
        if (isPositiveToolEventCondition(cur.left)) return true;
      }
    } else if (ts.isIfStatement(cur) && cur.thenStatement === child) {
      if (isPositiveToolEventCondition(cur.expression)) return true;
    } else if (ts.isConditionalExpression(cur) && cur.whenTrue === child) {
      if (isPositiveToolEventCondition(cur.condition)) return true;
    }
    child = cur;
    cur = cur.parent;
  }
  return false;
}

function isDynamicImportCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/** Check a single parsed source file for forbidden direct/aliased/namespace/dynamic plugin-loader usage. */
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

    // 2. Dynamic `import(...)` destructuring or namespace variable binding.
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

    // 3. Direct call `loader(...)`, namespace/dynamic property access `ns.loader`, or `(await import(...)).loader`.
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
      } else if (!referencesIdentifier(node.catchClause.block, varDecl.name.text)) {
        violations.push(`${rel}:${line + 1} catches ${varDecl.name.text} around callPluginWorker() without referencing or surfacing it`);
      }
    }
  });
  return violations;
}

test("AST checker self-test: catches aliased, namespace, and dynamic plugin imports, inverted bench guards, and bare catch blocks", () => {
  const aliased = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'import { moduleOf as loadMod } from "../plugins/registry.ts";\nvoid loadMod;\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(aliased.length > 0, "must catch aliased import of moduleOf");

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

  const dynMember = findPluginChokepointViolations(
    parseSource("synthetic.ts", 'export async function f(r: string) { const m = await import("../readings/mirrors/mirrors.ts"); return m.readMirrors(r); }\n'),
    "src/lifecycle/synthetic.ts",
  );
  assert.ok(dynMember.length > 0, "must catch dynamic namespace member access m.readMirrors");

  const invertedGuard = findMonotonicityViolations(
    parseSource("plugin-hooks.ts", 'export function f(event: string) { if (!TOOL_HOOKS.has(event) && isPluginBenched("r", "s", "k")) return; }\n'),
    "src/lifecycle/plugin-hooks.ts",
  );
  assert.ok(invertedGuard.length > 0, "must reject inverted !TOOL_HOOKS.has(...) guard");

  const invertedBool = findMonotonicityViolations(
    parseSource("plugin-hooks.ts", 'export function f(isToolEvent: boolean) { if (!isToolEvent && isPluginBenched("r", "s", "k")) return; }\n'),
    "src/lifecycle/plugin-hooks.ts",
  );
  assert.ok(invertedBool.length > 0, "must reject negated !isToolEvent guard");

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
});

test("plugin worker chokepoint: no lifecycle module outside plugin-worker.ts loads or invokes plugin modules directly", () => {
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

    // Bench the plugin's real health keys through recordPluginTimeout (writes .coherence/cache/plugin-warned/<stem>.json)
    // and assert isPluginBenched() is genuinely true before spawning hooks.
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

    // 1. Fresh unbenched session: cold PostToolUse (no cache) runs custom boundaries + hooks plugin cleanly.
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

    // 2. Benched session on PostToolUse: proves benching actually skips the benched hooks plugin on tool hooks!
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

    // 3. Same benched session on SubagentStop: MUST still run and refuse (benching never suppresses enforcing stops).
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
