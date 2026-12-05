/**
 * Structural monotonicity and plugin-worker chokepoint tests for `src/lifecycle/`:
 * 1. Every custom plugin execution in `src/lifecycle/` routes through `plugin-worker.ts`
 *    (no direct `moduleOf`/`moduleSyncOf` or engine provider loads outside the worker).
 * 2. Tool-hook timeout benching (`isPluginBenched`) never suppresses `Stop` or `SubagentStop`,
 *    and no `try/catch` around `callPluginWorker` silently swallows plugin failures.
 * 3. Cold-process custom-plugin parity: running `PostToolUse` (with no pre-seeded cache)
 *    and `SubagentStop` in a fresh process without `leak-guard.ts` eager parser startup
 *    produces zero `COHERENCE_PARSERS_NOT_STARTED` misses and still enforces `SubagentStop`
 *    even when tool hooks are pre-benched.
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

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LIFECYCLE_DIR = HERE;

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

function parseSource(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function walkAst(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkAst(child, visit));
}

function enclosingFunctionName(node: ts.Node): string | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isFunctionDeclaration(cur) && cur.name !== undefined) return cur.name.text;
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && cur.initializer !== undefined && (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))) {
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

function isGuardedByToolEvent(callNode: ts.CallExpression): boolean {
  let cur: ts.Node | undefined = callNode.parent;
  while (cur !== undefined) {
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const leftText = cur.left.getText();
      if (/\bisToolEvent\b|\bTOOL_HOOKS\.has\(/.test(leftText)) return true;
    }
    if (ts.isIfStatement(cur)) {
      const exprText = cur.expression.getText();
      if (/\bisToolEvent\b|\bTOOL_HOOKS\.has\(/.test(exprText)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

test("plugin worker chokepoint: no lifecycle module outside plugin-worker.ts loads or invokes plugin modules directly", () => {
  const FORBIDDEN_LOADERS = new Set([
    "moduleOf",
    "moduleSyncOf",
    "customBoundariesProvider",
    "customMirrorsAdviceProvider",
    "hookPluginFactories",
    "ciDeltaFactories",
  ]);
  const violations: string[] = [];
  for (const file of lifecycleSources()) {
    const rel = relative(REPO_ROOT, file);
    if (rel === "src/lifecycle/plugin-worker.ts") continue;
    const sf = parseSource(file);
    walkAst(sf, (node) => {
      if (ts.isImportDeclaration(node) && node.importClause !== undefined && !node.importClause.isTypeOnly) {
        const named = node.importClause.namedBindings;
        if (named !== undefined && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            if (!el.isTypeOnly && FORBIDDEN_LOADERS.has(el.name.text)) {
              const { line } = sf.getLineAndCharacterOfPosition(el.getStart(sf));
              violations.push(`${rel}:${line + 1} imports plugin loader ${el.name.text} directly (route through callPluginWorker)`);
            }
          }
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && FORBIDDEN_LOADERS.has(node.expression.text)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${rel}:${line + 1} calls ${node.expression.text}() directly outside plugin-worker.ts`);
      }
    });
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("enforcement-surface monotonicity: timeout benching never suppresses Stop/SubagentStop and callPluginWorker try/catch blocks never silently swallow errors", () => {
  const ALLOWED_TOOL_BENCH_FNS = new Set([
    "boundaryBeforeWrite",
    "boundaryAfterWriteWithCommit",
    "adviceBeforeWrite",
    "adviceAfterShell",
  ]);
  const violations: string[] = [];

  for (const file of lifecycleSources()) {
    const rel = relative(REPO_ROOT, file);
    const sf = parseSource(file);
    walkAst(sf, (node) => {
      // 1. Every call to isPluginBenched must be strictly scoped to tool hooks.
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "isPluginBenched") {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        if (rel === "src/lifecycle/plugin-hooks.ts") {
          if (!isGuardedByToolEvent(node)) {
            violations.push(`${rel}:${line + 1} calls isPluginBenched() without an enclosing TOOL_HOOKS / isToolEvent guard`);
          }
        } else {
          const fn = enclosingFunctionName(node);
          if (fn === undefined || !ALLOWED_TOOL_BENCH_FNS.has(fn)) {
            violations.push(`${rel}:${line + 1} calls isPluginBenched() inside ${fn ?? "<top-level>"} (benching is allowed only on tool hooks, never Stop/SubagentStop)`);
          }
        }
      }

      // 2. Any try/catch enclosing callPluginWorker must bind and handle the error (no bare catch {} silent swallow).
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
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});

test("cold-process custom-plugin parity: PostToolUse (no cache) and SubagentStop (with pre-benched tool hook) run cleanly without eager startParsers and enforce SubagentStop", async () => {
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

    // Pre-bench the plugin's tool-hook health keys in session storage; SubagentStop MUST still refuse.
    const sessionId = "cold-monotone-session";
    mkdirSync(join(project, ".coherence", "run", "plugin-health"), { recursive: true });
    writeFileSync(
      join(project, ".coherence", "run", "plugin-health", `${sessionId}.json`),
      JSON.stringify({
        warned: [],
        consecutiveTimeouts: { "hooks:custom-monotone": 3, "plugin:custom-monotone:enforcing-stop-guard": 3 },
        benched: ["hooks:custom-monotone", "plugin:custom-monotone:enforcing-stop-guard"],
      }),
    );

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
        'assert.deepEqual(notStartedLog, [], `${spec.label}: zero not-started parser misses`);',
      ].join("\n"),
    );

    const runCase = async (coldCase: { label: string; args: string[]; cwd: string; stdin: string; expectStatus: number; expectCombined?: string }): Promise<void> => {
      try {
        await execFileAsync(process.execPath, ["--disable-warning=ExperimentalWarning", runner], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            COHERENCE_NO_WARM_UP: "1",
            COHERENCE_TELEMETRY: "0",
            COHERENCE_NO_UPDATE_CHECK: "1",
            COHERENCE_NO_EAGER_PARSERS: "1",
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
      label: "cold PostToolUse with custom boundaries plugin (no pre-seeded cache)",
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
      expectCombined: "\\[custom-monotone\\]",
    });

    await runCase({
      label: "cold SubagentStop enforces custom contributor even when tool hooks are pre-benched",
      args: ["hook", "SubagentStop"],
      cwd: project,
      stdin: JSON.stringify({ cwd: project, session_id: sessionId, agent_type: "subagent" }),
      expectStatus: 2,
      expectCombined: "Custom enforcing stop guard refused",
    });
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});
