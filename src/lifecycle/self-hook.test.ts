/**
 * Self-hosting hook resilience (`self-hook.ts`) and lazy `startParsers()`
 * across CLI verbs and hook events.
 */

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { STRUCTURE_DIR } from "../structure/refresh.ts";
import { MIRRORS_DIR } from "../readings/mirrors/recorded.ts";
import { isFreshDist, isModuleLoadError, runSelfHook, type OutputStream } from "./self-hook.ts";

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

function capture(): { stream: OutputStream; text: () => string } {
  let out = "";
  return {
    stream: {
      write(chunk: string, done?: (error?: Error | null) => void): boolean {
        out += chunk;
        done?.(null);
        return true;
      },
    },
    text: () => out,
  };
}

test("self-hook has zero imports from src/, node_modules/, or child_process so it stays runnable mid-refactor and lets work-meter patch child_process first", () => {
  const source = readFileSync(SELF_HOOK, "utf8");
  const specifiers = [...source.matchAll(/(?:^|\n)\s*import\s+[^;]*?\s+from\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/g)].map((m) => m[1] ?? m[2]!);
  assert.ok(specifiers.length > 0, "imports node built-ins");
  for (const spec of specifiers) {
    assert.ok(spec.startsWith("node:"), `self-hook must import only node: built-ins, found "${spec}"`);
    assert.notEqual(spec, "node:child_process", "self-hook runs in-process and must not load child_process before work-meter");
  }
});

test("self-hook forwards exit 0/2/64/70/74/78 and runtime errors verbatim; catches static and dynamic module load failures, respects dist freshness and mid-hook side effects, and refuses Stop once", async () => {
  // 1. Real exit codes (0, 1, 2 refusal, 64 usage, 70 runtime, 74 output lost, 78 outside-root)
  //    and non-load runtime throws (JSON.parse SyntaxError, TypeError) are forwarded verbatim.
  const normalDir = makeCheckout({
    "src/cli.ts": [
      "export function endedAt(e) { return { code: typeof e?.code === 'number' ? e.code : 70, text: (e instanceof Error ? e.message : String(e)) + '\\n' }; }",
      "export async function main(argv, call) {",
      "  const chunks = [];",
      "  for await (const c of call.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);",
      "  const stdin = Buffer.concat(chunks).toString('utf8');",
      "  if (argv[0] === 'json-syntax-error') { JSON.parse('{bad'); }",
      "  if (argv[0] === 'regexp-syntax-error') { new RegExp('['); }",
      "  if (argv[0] === 'function-syntax-error') { new Function('{{{'); }",
      "  if (argv[0] === 'missing-pkg') { await import('coherence-nonexistent-runtime-pkg-xyz'); }",
      "  if (argv[0] === 'type-error') { throw new TypeError('real runtime bug'); }",
      "  const code = Number(argv[0]);",
      "  call.stdout.write(`out:${code}:${stdin}`);",
      "  call.stderr.write(`err:${code}`);",
      "  return code;",
      "}",
    ].join("\n"),
    "dist/cli.js": "export async function main(_a, c) { c.stdout.write('SHOULD_NOT_RUN'); return 0; }\n",
  });
  try {
    for (const code of [0, 1, 2, 64, 70, 74, 78]) {
      const out = capture();
      const err = capture();
      const res = await runSelfHook({ checkout: normalDir, args: [String(code)], stdin: Buffer.from('{"ok":true}'), stdout: out.stream, stderr: err.stream });
      assert.equal(res.mode, "source", `exit ${code} must not trigger fallback or degradation`);
      assert.equal(res.code, code, `exit ${code} preserved verbatim`);
      assert.equal(out.text(), `out:${code}:{"ok":true}`);
      assert.equal(err.text(), `err:${code}`);
    }

    // Runtime JSON.parse, RegExp, and Function SyntaxErrors, plus missing npm packages inside main(),
    // are NOT classified as local checkout load errors (all forward exit 70 unchanged).
    for (const [arg, pattern] of [
      ["json-syntax-error", /JSON|Expected property name/],
      ["regexp-syntax-error", /Invalid regular expression/],
      ["function-syntax-error", /Unexpected token/],
      ["missing-pkg", /Cannot find package/],
    ] as const) {
      const errOut = capture();
      const errErr = capture();
      const res = await runSelfHook({ checkout: normalDir, args: [arg], stdin: Buffer.from("{}"), stdout: errOut.stream, stderr: errErr.stream });
      assert.equal(res.mode, "source", `${arg} must stay mode=source, never degrade or fallback`);
      assert.equal(res.code, 70, `${arg} must forward exit 70`);
      assert.equal(errOut.text(), "");
      assert.match(errErr.text(), pattern);
    }

    // Runtime TypeError is NOT degraded (exits 70).
    const typeErrErr = capture();
    const typeErr = await runSelfHook({ checkout: normalDir, args: ["type-error"], stdin: Buffer.from("{}"), stdout: capture().stream, stderr: typeErrErr.stream });
    assert.equal(typeErr.mode, "source");
    assert.equal(typeErr.code, 70);
    assert.match(typeErrErr.text(), /real runtime bug/);
  } finally {
    rmSync(normalDir, { recursive: true, force: true });
  }

  // 2. Static load failures (SyntaxError, ERR_MODULE_NOT_FOUND, missing export) AND dynamic import()
  //    failures inside main() before runHook enters (broken hook.ts) fall back to fresh dist/cli.js
  //    with identical buffered stdin, preserving BOTH exit 0 AND exit 2 refusals!
  const loadCases: { label: string; files: Record<string, string> }[] = [
    { label: "static SyntaxError", files: { "src/cli.ts": "export const broken = (\n" } },
    { label: "static ERR_MODULE_NOT_FOUND", files: { "src/cli.ts": 'import "./does-not-exist-during-refactor.ts";\n' } },
    {
      label: "static missing export SyntaxError",
      files: { "src/helper.ts": "export const other = 1;\n", "src/cli.ts": 'import { noSuchExport } from "./helper.ts"; console.log(noSuchExport);\n' },
    },
    {
      label: "dynamic import() failure in hook.ts before runHook enters",
      files: {
        "src/lifecycle/hook.ts": 'import "../structure/renamed-mid-refactor.ts";\nexport function runHook() {}\n',
        "src/cli.ts": 'export async function main() { await import("./lifecycle/hook.ts"); return 0; }\n',
      },
    },
  ];
  for (const { label, files } of loadCases) {
    const dir = makeCheckout({
      ...files,
      "dist/cli.js": [
        "export async function main(argv, call) {",
        "  const chunks = [];",
        "  for await (const c of call.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);",
        "  const stdin = Buffer.concat(chunks).toString('utf8');",
        "  if (argv[0] === 'refuse') { call.stderr.write(`refused:${stdin}`); return 2; }",
        "  call.stdout.write(`fallback:${argv.join(',')}:${stdin}`);",
        "  return 0;",
        "}",
      ].join("\n"),
    });
    try {
      const okOut = capture();
      const ok = await runSelfHook({ checkout: dir, args: ["hook", "PreToolUse"], stdin: Buffer.from('{"tool":"Edit"}'), stdout: okOut.stream, stderr: capture().stream });
      assert.equal(ok.mode, "fallback", `${label}: falls back to fresh dist/cli.js`);
      assert.equal(ok.code, 0);
      assert.equal(okOut.text(), 'fallback:hook,PreToolUse:{"tool":"Edit"}', `${label}: buffered stdin delivered whole`);

      const refErr = capture();
      const refused = await runSelfHook({ checkout: dir, args: ["refuse"], stdin: Buffer.from('{"subagent":true}'), stdout: capture().stream, stderr: refErr.stream });
      assert.equal(refused.mode, "fallback");
      assert.equal(refused.code, 2, `${label}: fallback exit 2 refusal preserved verbatim`);
      assert.equal(refErr.text(), 'refused:{"subagent":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Stale dist/cli.js (older than .git/HEAD) is skipped rather than running an older build.
  const staleDir = makeCheckout({
    "src/cli.ts": 'import "./missing.ts";\n',
    "dist/cli.js": "export async function main(_a, c) { c.stdout.write('STALE_DIST_RAN'); return 2; }\n",
    ".git/HEAD": "ref: refs/heads/main\n",
    ".git/refs/heads/main": "0000000000000000000000000000000000000000\n",
  });
  try {
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(join(staleDir, "dist", "cli.js"), oldTime, oldTime);
    assert.equal(isFreshDist(staleDir, join(staleDir, "dist", "cli.js")), false);
    const out = capture();
    const err = capture();
    const res = await runSelfHook({ checkout: staleDir, args: ["hook", "PreToolUse"], stdin: Buffer.from("{}"), stdout: out.stream, stderr: err.stream });
    assert.equal(res.mode, "degraded");
    assert.equal(res.code, 0);
    assert.equal(out.text(), "", "stale dist/cli.js must not run");
    assert.match(err.text(), /dist\/cli\.js is older than HEAD; degrading without blocking/);
  } finally {
    rmSync(staleDir, { recursive: true, force: true });
  }

  // 4. Mid-hook dynamic import failure (after coherence.self-hook.entered was set) NEVER re-runs dist/cli.js
  //    (avoiding duplicate side effects), and degrades directly on PreToolUse.
  const midHookDir = makeCheckout({
    "src/cli.ts": [
      "export async function main() {",
      '  globalThis[Symbol.for("coherence.self-hook.entered")] = true;',
      '  await import("./economy/broken-mid-hook.ts");',
      "  return 0;",
      "}",
    ].join("\n"),
    "dist/cli.js": "export async function main(_a, c) { c.stdout.write('DUPLICATE_RUN'); return 0; }\n",
  });
  try {
    const out = capture();
    const err = capture();
    const res = await runSelfHook({ checkout: midHookDir, args: ["hook", "PreToolUse"], stdin: Buffer.from("{}"), stdout: out.stream, stderr: err.stream });
    assert.equal(res.mode, "degraded");
    assert.equal(res.code, 0);
    assert.equal(out.text(), "", "mid-hook failure must never re-run dist/cli.js");
    assert.match(err.text(), /mid-hook; degrading without blocking/);
  } finally {
    rmSync(midHookDir, { recursive: true, force: true });
  }

  // 5. Event-aware Stop refusal (H2): Stop/SubagentStop fail closed ONCE on a broken tree, then fail open on retry,
  //    while PreToolUse degrades to exit 0 so the agent stays unblocked to fix the break.
  const brokenDir = makeCheckout({
    "src/cli.ts": 'import "./moved-mid-refactor.ts";\n',
  });
  try {
    // PreToolUse degrades to exit 0 via real subprocess entrypoint.
    const preSub = spawnSync(process.execPath, [join(brokenDir, "src", "lifecycle", "self-hook.ts"), "hook", "PreToolUse"], {
      cwd: brokenDir,
      input: '{"tool_name":"Edit"}',
      encoding: "utf8",
    });
    assert.equal(preSub.status, 0, "PreToolUse degrades without blocking");
    assert.equal(preSub.stdout, "");
    assert.match(preSub.stderr, /^coherence self-hook: src\/cli\.ts failed to load \(.+\) and dist\/cli\.js is absent; degrading without blocking\n$/);

    // SubagentStop first attempt: refuses with exit 2 and reason on stderr.
    const subFirstErr = capture();
    const subFirst = await runSelfHook({ checkout: brokenDir, args: ["hook", "SubagentStop"], stdin: Buffer.from('{"stop_hook_active":false}'), stdout: capture().stream, stderr: subFirstErr.stream });
    assert.equal(subFirst.mode, "refused-stop");
    assert.equal(subFirst.code, 2);
    assert.match(subFirstErr.text(), /Regulate \(self-hook\): Coherence's source failed to load/);

    // SubagentStop retry (`stop_hook_active: true`): degrades to exit 0.
    const subRetry = await runSelfHook({ checkout: brokenDir, args: ["hook", "SubagentStop"], stdin: Buffer.from('{"stop_hook_active":true}'), stdout: capture().stream, stderr: capture().stream });
    assert.equal(subRetry.mode, "degraded");
    assert.equal(subRetry.code, 0);

    // Claude/Codex Stop first attempt: emits decision: "block" on stdout with exit 0; retry degrades.
    const stopFirstOut = capture();
    const stopFirst = await runSelfHook({ checkout: brokenDir, args: ["hook", "Stop"], stdin: Buffer.from('{"stop_hook_active":false}'), stdout: stopFirstOut.stream, stderr: capture().stream });
    assert.equal(stopFirst.mode, "refused-stop");
    assert.equal(stopFirst.code, 0);
    assert.equal((JSON.parse(stopFirstOut.text()) as { decision: string }).decision, "block");
    const stopRetry = await runSelfHook({ checkout: brokenDir, args: ["hook", "Stop"], stdin: Buffer.from('{"stop_hook_active":true}'), stdout: capture().stream, stderr: capture().stream });
    assert.equal(stopRetry.mode, "degraded");
    assert.equal(stopRetry.code, 0);

    // Antigravity Stop: refuses once with decision: "continue" on NO_TOOL_CALL + executionNum 0; degrades on executionNum > 0 or CANCELLED.
    const agyFirstOut = capture();
    const agyFirst = await runSelfHook({
      checkout: brokenDir,
      args: ["hook-antigravity", "Stop"],
      stdin: Buffer.from('{"terminationReason":"NO_TOOL_CALL","executionNum":0}'),
      stdout: agyFirstOut.stream,
      stderr: capture().stream,
    });
    assert.equal(agyFirst.mode, "refused-stop");
    assert.equal((JSON.parse(agyFirstOut.text()) as { decision: string }).decision, "continue");
    const agyRetry = await runSelfHook({
      checkout: brokenDir,
      args: ["hook-antigravity", "Stop"],
      stdin: Buffer.from('{"terminationReason":"NO_TOOL_CALL","executionNum":1}'),
      stdout: capture().stream,
      stderr: capture().stream,
    });
    assert.equal(agyRetry.mode, "degraded");
    const agyCancelled = await runSelfHook({
      checkout: brokenDir,
      args: ["hook-antigravity", "Stop"],
      stdin: Buffer.from('{"terminationReason":"CANCELLED","executionNum":0}'),
      stdout: capture().stream,
      stderr: capture().stream,
    });
    assert.equal(agyCancelled.mode, "degraded");
  } finally {
    rmSync(brokenDir, { recursive: true, force: true });
  }

  // 6. Direct classifier unit check.
  const notFound = Object.assign(new Error("Cannot find package 'web-tree-sitter'"), { code: "ERR_MODULE_NOT_FOUND" });
  assert.equal(isModuleLoadError(notFound), true);
  assert.equal(isModuleLoadError(notFound, { allowMissingPackage: false }), false, "missing npm package inside main() is a runtime error");
  assert.equal(isModuleLoadError(new SyntaxError("The requested module './x.ts' does not provide an export named 'foo'")), true);
  for (const fn of [() => JSON.parse("{"), () => new RegExp("["), () => new Function("{{{")]) {
    try {
      fn();
    } catch (e) {
      assert.equal(isModuleLoadError(e), false, `runtime ${String(e)} is not a module load error`);
    }
  }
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

function populateLazyProject(dir: string): void {
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  mkdirSync(join(dir, "src", "app"), { recursive: true });
  writeFileSync(join(dir, "coherence.config.json"), JSON.stringify({ name: "p", language: "typescript" }));
  writeFileSync(join(dir, "Project.spec.md"), "# Project\n\nFixture project.\n\n## layers\n- core: base layer\n- app -> core: application layer\n");
  writeFileSync(
    join(dir, "src", "core", "Core.spec.md"),
    "# Core\n\nCore layer.\nlayer: core\n\n## entrances\n- init: initializes core\n  handler: init in index.ts\n  control: none — fixture\n",
  );
  writeFileSync(
    join(dir, "src", "core", "Core.practice.md"),
    "- check-core: Check core before running.\n  when: command check-core\n  step: inspect core\n  learned: d-0000abcd\n  because: fixture\n",
  );
  mkdirSync(join(dir, ".coherence", "journal"), { recursive: true });
  writeFileSync(
    join(dir, ".coherence", "journal", "seed.jsonl"),
    `${JSON.stringify({ id: "d-0000abcd", kind: "decision", at: "2026-12-01T00:00:00.000Z", session: "seed", agent: "main", chose: "inspect core", over: "none", because: "fixture" })}\n`,
  );
  writeFileSync(join(dir, "src", "core", "index.ts"), "export function init(): number { return 1; }\n");
  writeFileSync(join(dir, "src", "app", "App.spec.md"), "# App\n\nApp layer.\nlayer: app\n");
  writeFileSync(join(dir, "src", "app", "index.ts"), 'import { init } from "../core/index.ts";\nexport const v = init();\n');
}

test("startParsers is lazy: parse-free verbs and Read hooks load zero web-tree-sitter modules, while parser-using verbs and fallback hook paths start parsers lazily with zero not-started misses", () => {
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

  // 3. Fresh subprocess (without leak-guard's startParsers):
  //    (a) Verify parse-free commands and hooks load 0 web-tree-sitter modules.
  //    (b) Verify dangling .git fallback hook path starts parsers lazily via withLazyParsers.
  const project = mkdtempSync(join(tmpdir(), "coherence-lazy-parse-proj-"));
  const danglingGitProj = mkdtempSync(join(tmpdir(), "coherence-lazy-dangling-git-"));
  const scratch = mkdtempSync(join(tmpdir(), "coherence-lazy-probe-"));
  try {
    populateLazyProject(project);
    populateLazyProject(danglingGitProj);
    // Dangling .git file: repositoryTop() sees `.git`, but `git ls-files` fails and falls back to projectPractices -> loadSpecModel!
    writeFileSync(join(danglingGitProj, ".git"), "gitdir: /nonexistent/dangling/worktree\n");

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
        `import { cli } from ${JSON.stringify(resolve(HERE, "..", "cli-fixture.ts"))};`,
        `const repo = ${JSON.stringify(REPO_ROOT)};`,
        `const project = ${JSON.stringify(project)};`,
        `const dangling = ${JSON.stringify(danglingGitProj)};`,
        `const logFile = ${JSON.stringify(logFile)};`,
        'const loads = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\\n").filter(Boolean) : []);',
        'const notStartedLog = [];',
        'globalThis[Symbol.for("coherence.parser.notStarted")] = notStartedLog;',
        "",
        "// (a) Parse-free commands & hooks must load ZERO web-tree-sitter modules.",
        'assert.equal((await cli(["help"], { cwd: repo })).status, 0);',
        'assert.equal((await cli(["telemetry", "status"], { cwd: project })).status, 0);',
        'assert.equal((await cli(["journal"], { cwd: project })).status, 0);',
        'assert.equal((await cli(["hook", "PostToolUse"], { cwd: repo, stdin: JSON.stringify({ cwd: repo, session_id: "lazy-test", tool_name: "Read", tool_input: { file_path: repo + "/src/cli.ts" } }) })).status, 0);',
        'assert.equal((await cli(["hook", "UserPromptSubmit"], { cwd: project, stdin: JSON.stringify({ cwd: project, session_id: "lazy-test", prompt: "hi" }) })).status, 0);',
        'assert.deepEqual(loads(), [], "help, telemetry status, journal, PostToolUse(Read), and UserPromptSubmit must not load web-tree-sitter");',
        "",
        "// (b) PreToolUse on a dangling .git root triggers withLazyParsers fallback and delivers the practice (not silently dropped!).",
        'const danglingPre = await cli(["hook", "PreToolUse"], { cwd: dangling, stdin: JSON.stringify({ cwd: dangling, session_id: "lazy-dangling", tool_name: "Bash", tool_input: { command: "check-core" } }) });',
        "assert.equal(danglingPre.status, 0, danglingPre.stderr);",
        'assert.match(danglingPre.stdout, /check-core/, "dangling .git fallback must still deliver the practice");',
        'assert.ok(loads().length > 0, "lazy fallback loaded web-tree-sitter");',
        "// Clear the one expected on-demand retry miss from withLazyParsers.",
        "notStartedLog.length = 0;",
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
    rmSync(danglingGitProj, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

function backgroundReadingsAlive(project: string): number[] {
  return [join(project, MIRRORS_DIR, "refresh.json"), join(project, STRUCTURE_DIR, "refresh.json")].flatMap((markPath) => {
    if (!existsSync(markPath)) return [];
    const { pid } = JSON.parse(readFileSync(markPath, "utf8")) as { pid: number };
    try {
      process.kill(pid, 0);
      return [pid];
    } catch {
      return [];
    }
  });
}

async function untilBackgroundReadingsEnd(project: string, timeoutMs = 30_000): Promise<void> {
  const giveUpAt = Date.now() + timeoutMs;
  while (backgroundReadingsAlive(project).length > 0 && Date.now() < giveUpAt) await new Promise((wake) => setTimeout(wake, 50));
}

test("each parser-using verb and hook event (including Stop and SubagentStop) starts parsers lazily in its own cold process with zero not-started misses", async () => {
  const project = mkdtempSync(join(tmpdir(), "coherence-lazy-cold-proj-"));
  const scratch = mkdtempSync(join(tmpdir(), "coherence-lazy-cold-runner-"));
  try {
    populateLazyProject(project);
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], {
        cwd: project,
        encoding: "utf8",
      });
    assert.equal(git("init", "-q", "-b", "main").status, 0);
    assert.equal(git("add", "-A").status, 0);
    assert.equal(git("commit", "-q", "-m", "seed").status, 0);
    // Modify a tracked file so Stop & SubagentStop actually run changed-file spec, lexicon, and boundary checks.
    writeFileSync(join(project, "src", "app", "index.ts"), 'import { init } from "../core/index.ts";\nexport const v = init() + 1;\n');

    const coldRunner = join(scratch, "cold-case.mjs");
    writeFileSync(
      coldRunner,
      [
        'import assert from "node:assert/strict";',
        `import { cli } from ${JSON.stringify(resolve(HERE, "..", "cli-fixture.ts"))};`,
        "const notStartedLog = [];",
        'globalThis[Symbol.for("coherence.parser.notStarted")] = notStartedLog;',
        "const spec = JSON.parse(process.env.COHERENCE_COLD_CASE);",
        "const res = await cli(spec.args, { cwd: spec.cwd, ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }) });",
        'assert.equal(res.status, spec.expectStatus, `${spec.label}: status ${res.status}\\n${res.stderr}${res.stdout}`);',
        'if (spec.expectOut) assert.match(res.stdout, new RegExp(spec.expectOut), `${spec.label}: stdout=${res.stdout}`);',
        'if (spec.rejectOut) assert.doesNotMatch(res.stdout, new RegExp(spec.rejectOut), `${spec.label}: stdout=${res.stdout}`);',
        'assert.deepEqual(notStartedLog, [], `${spec.label}: zero not-started parser misses from a cold process`);',
      ].join("\n"),
    );

    const coldCases: { label: string; args: string[]; cwd: string; stdin?: string; expectStatus: number; expectOut?: string; rejectOut?: string }[] = [
      { label: "spec --check", args: ["spec", "--check"], cwd: project, expectStatus: 0 },
      { label: "boundaries --check", args: ["boundaries", "--check"], cwd: project, expectStatus: 0 },
      {
        label: "PreToolUse code write",
        args: ["hook", "PreToolUse"],
        cwd: project,
        stdin: JSON.stringify({
          cwd: project,
          session_id: "lazy-cold-pre",
          tool_name: "Write",
          tool_input: {
            file_path: project + "/src/core/index.ts",
            content: 'import { v } from "../app/index.ts";\nexport function init(): number { return v; }\n',
          },
        }),
        expectStatus: 0,
        expectOut: "Boundary \\(layer\\):",
      },
      {
        label: "PostToolUse spec edit",
        args: ["hook", "PostToolUse"],
        cwd: project,
        stdin: JSON.stringify({ cwd: project, session_id: "lazy-cold-post", tool_name: "Write", tool_input: { file_path: project + "/src/core/Core.spec.md" } }),
        expectStatus: 0,
        rejectOut: "could not be read",
      },
      {
        label: "Stop on dirty checkout",
        args: ["hook", "Stop"],
        cwd: project,
        stdin: JSON.stringify({ cwd: project, session_id: "lazy-cold-stop" }),
        expectStatus: 0,
      },
      {
        label: "SubagentStop on dirty checkout",
        args: ["hook", "SubagentStop"],
        cwd: project,
        stdin: JSON.stringify({ cwd: project, session_id: "lazy-cold-sub", agent_type: "subagent" }),
        expectStatus: 0,
      },
      {
        label: "decide --about",
        args: ["decide", "use core", "--over", "none", "--because", "fixture", "--about", "src/core", "--session", "s-lazy-dec", "--agent", "main"],
        cwd: project,
        expectStatus: 0,
      },
      {
        label: "defect --component",
        args: ["defect", "broken parse", "--evidence", "fixture", "--component", "src/core", "--session", "s-lazy-def", "--agent", "main"],
        cwd: project,
        expectStatus: 0,
      },
      {
        label: "enact",
        args: ["enact", "src/core/check-core", "--step", "1=done", "--session", "s-lazy-en", "--agent", "main"],
        cwd: project,
        expectStatus: 0,
      },
      {
        label: "telemetry flush --collect",
        args: ["telemetry", "flush", "--root", project, "--host", "claude", "--collect"],
        cwd: project,
        expectStatus: 0,
      },
    ];
    const runCold = async (coldCase: (typeof coldCases)[number]): Promise<void> => {
      try {
        await execFileAsync(process.execPath, ["--disable-warning=ExperimentalWarning", coldRunner], {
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
    // Seed boundary cache first with a cold `boundaries --check`, then run the read/write cases in parallel,
    // and run `PostToolUse spec edit` (which invalidates the boundary cache) last so cases never race on the cache file.
    const seedCase = coldCases.find((c) => c.label === "boundaries --check")!;
    const specPostCase = coldCases.find((c) => c.label === "PostToolUse spec edit")!;
    const parallelCases = coldCases.filter((c) => c !== seedCase && c !== specPostCase);
    await runCold(seedCase);
    const settled = await Promise.allSettled(parallelCases.map(runCold));
    for (const r of settled) if (r.status === "rejected") throw r.reason;
    await runCold(specPostCase);
  } finally {
    await untilBackgroundReadingsEnd(project);
    rmSync(project, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("cold-cache hook events (SessionStart, PreToolUse code write, PostToolUse code write) start parsers lazily without a pre-seeded boundary cache", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "coherence-cold-nocache-runner-"));
  const projects: string[] = [];
  const makeFreshProject = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "coherence-cold-nocache-proj-"));
    projects.push(dir);
    populateLazyProject(dir);
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
      });
    assert.equal(git("init", "-q", "-b", "main").status, 0);
    assert.equal(git("add", "-A").status, 0);
    assert.equal(git("commit", "-q", "-m", "seed").status, 0);
    return dir;
  };
  try {
    const coldRunner = join(scratch, "cold-nocache.mjs");
    writeFileSync(
      coldRunner,
      [
        'import assert from "node:assert/strict";',
        `import { cli } from ${JSON.stringify(resolve(HERE, "..", "cli-fixture.ts"))};`,
        "const notStartedLog = [];",
        'globalThis[Symbol.for("coherence.parser.notStarted")] = notStartedLog;',
        "const spec = JSON.parse(process.env.COHERENCE_COLD_CASE);",
        "const res = await cli(spec.args, { cwd: spec.cwd, ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }) });",
        'assert.equal(res.status, spec.expectStatus, `${spec.label}: status ${res.status}\\n${res.stderr}${res.stdout}`);',
        'if (spec.expectOut) assert.match(res.stdout, new RegExp(spec.expectOut), `${spec.label}: stdout=${res.stdout}`);',
        'if (spec.rejectOut) assert.doesNotMatch(res.stdout, new RegExp(spec.rejectOut), `${spec.label}: stdout=${res.stdout}`);',
        'assert.deepEqual(notStartedLog, [], `${spec.label}: zero not-started parser misses when boundary cache is absent`);',
      ].join("\n"),
    );

    const pSeeded = makeFreshProject();
    const pPreNoCache = makeFreshProject();
    const pPostNoCache = makeFreshProject();
    writeFileSync(join(pPostNoCache, "src", "core", "index.ts"), 'import { v } from "../app/index.ts";\nexport function init(): number { return v; }\n');

    const runCase = async (coldCase: { label: string; args: string[]; cwd: string; stdin: string; expectStatus: number; expectOut?: string; rejectOut?: string }): Promise<void> => {
      try {
        await execFileAsync(process.execPath, ["--disable-warning=ExperimentalWarning", coldRunner], {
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

    // 1. Run SessionStart (seeds .coherence/cache/boundaries.json lazily) in parallel with
    //    no-cache PreToolUse & PostToolUse code writes (which deliberately emit no boundary advice when no cache exists).
    const firstBatch = [
      {
        label: "SessionStart (no cache)",
        args: ["hook", "SessionStart"],
        cwd: pSeeded,
        stdin: JSON.stringify({ cwd: pSeeded, session_id: "cold-nocache-start" }),
        expectStatus: 0,
      },
      {
        label: "PreToolUse code write (no cache)",
        args: ["hook", "PreToolUse"],
        cwd: pPreNoCache,
        stdin: JSON.stringify({
          cwd: pPreNoCache,
          session_id: "cold-nocache-pre",
          tool_name: "Write",
          tool_input: {
            file_path: join(pPreNoCache, "src", "core", "index.ts"),
            content: 'import { v } from "../app/index.ts";\nexport function init(): number { return v; }\n',
          },
        }),
        expectStatus: 0,
        rejectOut: "Boundary \\(",
      },
      {
        label: "PostToolUse code write (no cache)",
        args: ["hook", "PostToolUse"],
        cwd: pPostNoCache,
        stdin: JSON.stringify({
          cwd: pPostNoCache,
          session_id: "cold-nocache-post",
          tool_name: "Write",
          tool_input: {
            file_path: join(pPostNoCache, "src", "core", "index.ts"),
            content: 'import { v } from "../app/index.ts";\nexport function init(): number { return v; }\n',
          },
        }),
        expectStatus: 0,
        rejectOut: "Boundary \\(",
      },
    ];
    const settledFirst = await Promise.allSettled(firstBatch.map(runCase));
    for (const r of settledFirst) if (r.status === "rejected") throw r.reason;

    assert.equal(existsSync(join(pSeeded, ".coherence", "cache", "boundaries.json")), true, "SessionStart must create .coherence/cache/boundaries.json");

    // 2. Now that SessionStart seeded .coherence/cache/boundaries.json on pSeeded, verify cold PostToolUse code write reports the layer violation with zero parser misses.
    writeFileSync(join(pSeeded, "src", "core", "index.ts"), 'import { v } from "../app/index.ts";\nexport function init(): number { return v; }\n');
    await runCase({
      label: "PostToolUse code write (SessionStart-seeded cache)",
      args: ["hook", "PostToolUse"],
      cwd: pSeeded,
      stdin: JSON.stringify({
        cwd: pSeeded,
        session_id: "cold-seeded-post",
        tool_name: "Write",
        tool_input: {
          file_path: join(pSeeded, "src", "core", "index.ts"),
          content: 'import { v } from "../app/index.ts";\nexport function init(): number { return v; }\n',
        },
      }),
      expectStatus: 0,
      expectOut: "Boundary \\(layer\\):",
    });
  } finally {
    for (const coldProject of projects) await untilBackgroundReadingsEnd(coldProject);
    for (const p of projects) rmSync(p, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});
