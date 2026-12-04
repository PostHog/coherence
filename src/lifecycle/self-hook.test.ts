/**
 * Self-hosting hook resilience (`self-hook.ts`) and lazy `startParsers()`
 * across CLI verbs and hook events.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isLoadFailure, runSelfHook } from "./self-hook.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const SELF_HOOK = resolve(HERE, "self-hook.ts");
const CLI = resolve(HERE, "..", "cli.ts");

function makeCheckout(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "coherence-self-hook-"));
  mkdirSync(join(dir, "src", "lifecycle"), { recursive: true });
  copyFileSync(SELF_HOOK, join(dir, "src", "lifecycle", "self-hook.ts"));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}

test("self-hook has zero imports from src/ or node_modules/ so it stays runnable mid-refactor", () => {
  const source = readFileSync(SELF_HOOK, "utf8");
  const specifiers = [...source.matchAll(/(?:^|\n)\s*import\s+[^;]*?\s+from\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/g)].map((m) => m[1] ?? m[2]!);
  assert.ok(specifiers.length > 0, "imports node built-ins");
  for (const spec of specifiers) {
    assert.ok(spec.startsWith("node:"), `self-hook must import only node: built-ins, found "${spec}"`);
  }
});

test("self-hook forwards exit 0, exit 2 refusals, exit 78 outside-root, non-load exit 1, and signals verbatim; falls back to dist/cli.js or degrades only on module/syntax load failure", async () => {
  // 1. Exit 0, exit 2 (refusal), exit 64, exit 70, exit 74, exit 78 (outside-root), and non-load exit 1 are forwarded verbatim.
  const dir = makeCheckout({
    "src/cli.ts": [
      'import { readFileSync } from "node:fs";',
      "const code = Number(process.argv[2]);",
      "const stdin = readFileSync(0, 'utf8');",
      'process.stdout.write(`out:${code}:${stdin}`);',
      'process.stderr.write(`err:${code}`);',
      "process.exit(code);",
    ].join("\n"),
    "dist/cli.js": 'process.stdout.write("SHOULD_NOT_RUN"); process.exit(0);\n',
  });
  try {
    for (const code of [0, 1, 2, 64, 70, 74, 78]) {
      const res = await runSelfHook({ checkout: dir, args: [String(code)], stdin: Buffer.from('{"ok":true}') });
      assert.equal(res.mode, "source", `exit ${code} must not trigger fallback or degradation`);
      assert.equal(res.code, code, `exit ${code} preserved verbatim`);
      assert.equal(res.signal, null);
      assert.equal(res.stdout.toString("utf8"), `out:${code}:{"ok":true}`);
      assert.equal(res.stderr.toString("utf8"), `err:${code}`);
    }

    // Even exit 1 with empty stdout whose stderr is NOT a module/syntax load failure is preserved verbatim.
    writeFileSync(join(dir, "src", "cli.ts"), 'process.stderr.write("ordinary check failure\\n"); process.exit(1);\n');
    const nonLoad = await runSelfHook({ checkout: dir, args: [], stdin: Buffer.from("{}") });
    assert.equal(nonLoad.mode, "source");
    assert.equal(nonLoad.code, 1);
    assert.equal(nonLoad.stderr.toString("utf8"), "ordinary check failure\n");

    // Signal termination (SIGTERM) is forwarded verbatim, never degraded to 0.
    writeFileSync(join(dir, "src", "cli.ts"), 'process.kill(process.pid, "SIGTERM");\n');
    const signaled = await runSelfHook({ checkout: dir, args: [], stdin: Buffer.from("{}") });
    assert.equal(signaled.mode, "source");
    assert.equal(signaled.signal, "SIGTERM");
    assert.equal(signaled.code, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Startup SyntaxError and ERR_MODULE_NOT_FOUND fall back to dist/cli.js with identical buffered stdin,
  //    preserving BOTH exit 0 AND exit 2 refusals from dist/cli.js!
  const cases: { label: string; src: string }[] = [
    { label: "SyntaxError", src: "export const broken = (\n" },
    { label: "ERR_MODULE_NOT_FOUND", src: 'import "./does-not-exist-during-refactor.ts";\n' },
    { label: "missing export SyntaxError", src: 'import { noSuchExport } from "./helper.ts"; console.log(noSuchExport);\n' },
  ];
  for (const { label, src } of cases) {
    const fallbackDir = makeCheckout({
      "src/helper.ts": "export const somethingElse = 1;\n",
      "src/cli.ts": src,
      "dist/cli.js": [
        'import { readFileSync } from "node:fs";',
        "const stdin = readFileSync(0, 'utf8');",
        'if (process.argv[2] === "refuse") { process.stderr.write(`refused:${stdin}`); process.exit(2); }',
        'process.stdout.write(`fallback:${process.argv.slice(2).join(",")}:${stdin}`);',
      ].join("\n"),
    });
    try {
      const ok = await runSelfHook({ checkout: fallbackDir, args: ["hook", "PreToolUse"], stdin: Buffer.from('{"tool":"Edit"}') });
      assert.equal(ok.mode, "fallback", `${label}: falls back to dist/cli.js`);
      assert.equal(ok.code, 0);
      assert.equal(ok.stdout.toString("utf8"), 'fallback:hook,PreToolUse:{"tool":"Edit"}', `${label}: buffered stdin delivered whole to fallback`);

      const refused = await runSelfHook({ checkout: fallbackDir, args: ["refuse"], stdin: Buffer.from('{"subagent":true}') });
      assert.equal(refused.mode, "fallback", `${label}: refusal via fallback`);
      assert.equal(refused.code, 2, `${label}: fallback exit 2 refusal preserved verbatim`);
      assert.equal(refused.stderr.toString("utf8"), 'refused:{"subagent":true}');

      // Also exercise the real CLI entrypoint via subprocess.
      const sub = spawnSync(process.execPath, [join(fallbackDir, "src", "lifecycle", "self-hook.ts"), "hook", "Stop"], {
        cwd: fallbackDir,
        input: '{"event":"Stop"}',
        encoding: "utf8",
      });
      assert.equal(sub.status, 0, sub.stderr);
      assert.equal(sub.stdout, 'fallback:hook,Stop:{"event":"Stop"}');
    } finally {
      rmSync(fallbackDir, { recursive: true, force: true });
    }
  }

  // 3. When dist/cli.js is absent OR also fails to load, degrades cleanly to exit 0 with concise stderr advisory.
  const absentFallback = makeCheckout({
    "src/cli.ts": 'import "./moved-mid-refactor.ts";\n',
  });
  try {
    const sub = spawnSync(process.execPath, [join(absentFallback, "src", "lifecycle", "self-hook.ts"), "hook", "PreToolUse"], {
      cwd: absentFallback,
      input: '{"tool":"Edit"}',
      encoding: "utf8",
    });
    assert.equal(sub.status, 0, "degrades without blocking");
    assert.equal(sub.stdout, "");
    assert.match(sub.stderr, /^coherence self-hook: src\/cli\.ts failed to load \(.+\) and dist\/cli\.js is absent; degrading without blocking\n$/);
  } finally {
    rmSync(absentFallback, { recursive: true, force: true });
  }

  const bothBroken = makeCheckout({
    "src/cli.ts": "export const broken = (\n",
    "dist/cli.js": 'import "./missing-dist.js";\n',
  });
  try {
    const res = await runSelfHook({ checkout: bothBroken, args: ["hook", "PreToolUse"], stdin: Buffer.from("{}") });
    assert.equal(res.mode, "degraded");
    assert.equal(res.code, 0);
    assert.equal(res.stdout.length, 0);
    assert.match(res.stderr.toString("utf8"), /^coherence self-hook: src\/cli\.ts failed to load \(.+\) and dist\/cli\.js failed to load \(.+\); degrading without blocking\n$/);
  } finally {
    rmSync(bothBroken, { recursive: true, force: true });
  }

  // 4. Direct helper guard: stdout written before exit 1 is never classified as a startup load failure.
  assert.equal(
    isLoadFailure({ code: 1, signal: null, stdout: Buffer.from("partial"), stderr: Buffer.from("SyntaxError: unexpected\n") }),
    false,
    "stdout already written means main() ran",
  );
});

/** Run `node src/cli.ts ...` in a fresh subprocess with a module-load hook that logs every web-tree-sitter resolution. */
function runWithLoadTrace(args: string[], options: { cwd?: string; stdin?: string } = {}): { status: number | null; stdout: string; stderr: string; treeSitterLoads: string[] } {
  const scratch = mkdtempSync(join(tmpdir(), "coherence-lazy-parsers-"));
  try {
    const loader = join(scratch, "trace-loader.mjs");
    const logFile = join(scratch, "loads.txt");
    writeFileSync(
      loader,
      [
        'import { registerHooks } from "node:module";',
        'import { appendFileSync } from "node:fs";',
        "const log = process.env.COHERENCE_TREE_SITTER_LOG;",
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "web-tree-sitter" || specifier.includes("web-tree-sitter")) {',
        '      appendFileSync(log, specifier + "\\n");',
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
      ].join("\n"),
    );
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `--import=${loader}`, CLI, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      input: options.stdin ?? "",
      encoding: "utf8",
      env: {
        ...process.env,
        COHERENCE_NO_WARM_UP: "1",
        COHERENCE_TELEMETRY: "0",
        COHERENCE_NO_UPDATE_CHECK: "1",
        COHERENCE_TREE_SITTER_LOG: logFile,
      },
      timeout: 30_000,
    });
    const treeSitterLoads = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, treeSitterLoads };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("startParsers is lazy: version, help, and no-write Read hooks load zero web-tree-sitter modules, while boundaries, spec --check, and code-write PreToolUse parse cleanly", () => {
  // 1. Real CLI binary: `version` loads 0 web-tree-sitter modules.
  const ver = runWithLoadTrace(["version"]);
  assert.equal(ver.status, 0, ver.stderr);
  assert.deepEqual(ver.treeSitterLoads, [], "coherence version must not load web-tree-sitter");

  // 2. Real CLI binary: no-write `PreToolUse` (`Read`) loads 0 web-tree-sitter modules.
  const preRead = runWithLoadTrace(["hook", "PreToolUse"], {
    stdin: JSON.stringify({ cwd: REPO_ROOT, session_id: "lazy-test", tool_name: "Read", tool_input: { file_path: join(REPO_ROOT, "src/cli.ts") } }),
  });
  assert.equal(preRead.status, 0, preRead.stderr);
  assert.deepEqual(preRead.treeSitterLoads, [], "no-write PreToolUse (Read) must not load web-tree-sitter");

  // 3. Fresh subprocess (without leak-guard's startParsers): verify help, PostToolUse (Read), and UserPromptSubmit
  //    load 0 web-tree-sitter modules, then verify spec --check, boundaries --check, and code-write PreToolUse
  //    load web-tree-sitter lazily and parse cleanly.
  const project = mkdtempSync(join(tmpdir(), "coherence-lazy-parse-proj-"));
  const scratch = mkdtempSync(join(tmpdir(), "coherence-lazy-probe-"));
  try {
    mkdirSync(join(project, "src", "core"), { recursive: true });
    mkdirSync(join(project, "src", "app"), { recursive: true });
    writeFileSync(join(project, "coherence.config.json"), JSON.stringify({ name: "p", language: "typescript" }));
    writeFileSync(
      join(project, "Project.spec.md"),
      "# Project\n\nFixture project.\n\n## layers\n- core: base layer\n- app -> core: application layer\n",
    );
    writeFileSync(
      join(project, "src", "core", "Core.spec.md"),
      "# Core\n\nCore layer.\nlayer: core\n\n## entrances\n- init: initializes core\n  handler: init in index.ts\n  control: none — fixture\n",
    );
    writeFileSync(join(project, "src", "core", "index.ts"), "export function init(): number { return 1; }\n");
    writeFileSync(join(project, "src", "app", "App.spec.md"), "# App\n\nApp layer.\nlayer: app\n");
    writeFileSync(join(project, "src", "app", "index.ts"), 'import { init } from "../core/index.ts";\nexport const v = init();\n');

    const loader = join(scratch, "trace-loader.mjs");
    const logFile = join(scratch, "loads.txt");
    const probe = join(scratch, "probe.mjs");
    writeFileSync(
      loader,
      [
        'import { registerHooks } from "node:module";',
        'import { appendFileSync } from "node:fs";',
        "const log = process.env.COHERENCE_TREE_SITTER_LOG;",
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "web-tree-sitter" || specifier.includes("web-tree-sitter")) {',
        '      appendFileSync(log, specifier + "\\n");',
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
      ].join("\n"),
    );
    writeFileSync(
      probe,
      [
        'import assert from "node:assert/strict";',
        'import { existsSync, readFileSync } from "node:fs";',
        `import { cli } from ${JSON.stringify(resolve(HERE, "cli-fixture.ts"))};`,
        `const repo = ${JSON.stringify(REPO_ROOT)};`,
        `const project = ${JSON.stringify(project)};`,
        `const logFile = ${JSON.stringify(logFile)};`,
        'const loads = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\\n").filter(Boolean) : []);',
        "",
        'const help = await cli(["help"], { cwd: repo });',
        "assert.equal(help.status, 0, help.stderr);",
        'const postRead = await cli(["hook", "PostToolUse"], { cwd: repo, stdin: JSON.stringify({ cwd: repo, session_id: "lazy-test", tool_name: "Read", tool_input: { file_path: repo + "/src/cli.ts" } }) });',
        "assert.equal(postRead.status, 0, postRead.stderr);",
        'const prompt = await cli(["hook", "UserPromptSubmit"], { cwd: project, stdin: JSON.stringify({ cwd: project, session_id: "lazy-test", prompt: "hi" }) });',
        "assert.equal(prompt.status, 0, prompt.stderr);",
        'assert.deepEqual(loads(), [], "help, PostToolUse(Read), and UserPromptSubmit must not load web-tree-sitter");',
        "",
        'const specCheck = await cli(["spec", "--check"], { cwd: project });',
        "assert.equal(specCheck.status, 0, specCheck.stderr + specCheck.stdout);",
        'assert.ok(loads().length > 0, "spec --check loads web-tree-sitter lazily");',
        "",
        'const boundariesCheck = await cli(["boundaries", "--check"], { cwd: project });',
        "assert.equal(boundariesCheck.status, 0, boundariesCheck.stderr + boundariesCheck.stdout);",
        "",
        'const preWrite = await cli(["hook", "PreToolUse"], {',
        "  cwd: project,",
        "  stdin: JSON.stringify({",
        "    cwd: project,",
        '    session_id: "lazy-test",',
        '    tool_name: "Write",',
        "    tool_input: {",
        '      file_path: project + "/src/core/index.ts",',
        '      content: \'import { v } from "../app/index.ts";\\nexport function init(): number { return v; }\\n\',',
        "    },",
        "  }),",
        "});",
        "assert.equal(preWrite.status, 0, preWrite.stderr);",
        'assert.match(preWrite.stdout, /Boundary \\(layer\\):/, "code-write PreToolUse catches upward boundary violations");',
      ].join("\n"),
    );

    const ran = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `--import=${loader}`, probe], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        COHERENCE_NO_WARM_UP: "1",
        COHERENCE_TELEMETRY: "0",
        COHERENCE_NO_UPDATE_CHECK: "1",
        COHERENCE_TREE_SITTER_LOG: logFile,
      },
      timeout: 30_000,
    });
    assert.equal(ran.status, 0, ran.stderr + ran.stdout);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});
