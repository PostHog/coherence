import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { computeBoundaryDelta, formatBoundaryDelta } from "./boundaries.ts";
import { computeFileHealthDelta, countFileLines, moduleLevelMutableStores } from "./file-health.ts";
import { renderReport, type ProjectReport } from "../lifecycle/ci-report.ts";
import { startParsers } from "../plugins/syntax-trees.ts";
import { loadSpecModel } from "../spec/model.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

before(async () => {
  await startParsers();
});

function makeGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "coherence-file-health-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  assert.equal(git("init", "-q", "-b", "main").status, 0);
  assert.equal(git("add", "-A").status, 0);
  assert.equal(git("commit", "-q", "-m", "seed").status, 0);
  return dir;
}

test("file-health.ts has zero static runtime import of typescript and degrades gracefully when typescript is absent", () => {
  const src = readFileSync(resolve(HERE, "file-health.ts"), "utf8");
  assert.doesNotMatch(src, /^\s*import\s+(?!type\b).*["']typescript["']/m, "must not statically import typescript at runtime");
  assert.equal(countFileLines(""), 0);
  assert.equal(countFileLines("a"), 1);
  assert.equal(countFileLines("a\n"), 1);
  assert.equal(countFileLines("a\nb\n"), 2);
  // Missing optional typescript skips module-state detection cleanly without throwing.
  assert.deepEqual([...moduleLevelMutableStores("src/a.ts", "let x = 1;\nconst M = new Map(); M.set('a', 1);\n", null)], []);
});

test("moduleLevelMutableStores detects mutated ALL_CAPS and camelCase caches while ignoring read-only constants, frozen values, perProcess, and locals", () => {
  const found = moduleLevelMutableStores(
    "src/plugins/state.ts",
    [
      'const ALLOWED_ROLES = new Set(["a", "b"]);',
      "const FROZEN = Object.freeze({});",
      "const SCOPED = perProcess(() => new Map());",
      "const CONST_ARR = [] as const;",
      "const CACHED_PROVIDERS = new Map<string, unknown>();",
      "let activeSink = undefined;",
      "const byRoot = new Map<string, string>();",
      "const seen = new Set<string>();",
      "const cache: string[] = [];",
      "export function work() {",
      "  let local = 1;",
      "  const localMap = new Map();",
      '  CACHED_PROVIDERS.set("k", 1);',
      '  byRoot.set("r", "v");',
      '  seen.add("x");',
      '  cache.push("y");',
      '  return local + localMap.size + (ALLOWED_ROLES.has("a") ? 1 : 0);',
      "}",
      "export function shadowsTopLevel() {",
      '  const ALLOWED_ROLES = new Set<string>();',
      '  ALLOWED_ROLES.add("shadowed");',
      "  return ALLOWED_ROLES.size;",
      "}",
    ].join("\n"),
  );
  assert.deepEqual([...found].sort(), ["CACHED_PROVIDERS", "activeSink", "byRoot", "cache", "seen"]);
});

test("computeBoundaryDelta handles moved/renamed large files without false bloat, respects project ignore config, and works on single-component projects", () => {
  const bigFile = Array.from({ length: 900 }, (_, i) => `export const c${i} = ${i};`).join("\n") + "\n";
  const root = makeGitRepo({
    "coherence.config.json": JSON.stringify({ name: "health-single", language: "typescript", ignore: ["src/generated"] }),
    "src/Project.spec.md": "# Health Single\n\nSingle-component project.\n",
    "src/old-big.ts": bigFile,
    "src/plain-mv-old.ts": bigFile,
    "src/small.ts": "export const start = 1;\n",
  });

  try {
    // 1. Moving a 900-line file via git mv OR unstaged plain mv must NOT report file bloat.
    const mv = spawnSync("git", ["mv", "src/old-big.ts", "src/new-big.ts"], { cwd: root, encoding: "utf8" });
    assert.equal(mv.status, 0, mv.stderr);
    renameSync(join(root, "src/plain-mv-old.ts"), join(root, "src/plain-mv-new.ts"));

    // 2. Ignored folder bloat must NOT be reported.
    mkdirSync(join(root, "src", "generated"), { recursive: true });
    writeFileSync(join(root, "src", "generated", "gen.ts"), `${bigFile}let g1 = 1;\nlet g2 = 2;\n`);

    // 3. Real module-state proliferation in src/small.ts MUST be reported even in a 1-component project.
    writeFileSync(
      join(root, "src/small.ts"),
      [
        "export const start = 1;",
        "const CACHED_A = new Map<string, number>();",
        "const CACHED_B = new Set<string>();",
        "export function touch() { CACHED_A.set('a', 1); CACHED_B.add('b'); }",
      ].join("\n") + "\n",
    );

    const delta = computeBoundaryDelta(root, "HEAD", ["src/new-big.ts", "src/plain-mv-old.ts", "src/plain-mv-new.ts", "src/generated/gen.ts", "src/small.ts"]);
    assert.ok(delta !== undefined, "1-component project with state growth should still return a delta");
    assert.equal(delta.fileBloat, undefined, "renamed 900-line file and ignored folder must not report bloat");
    assert.equal(delta.moduleStateGrowth?.length, 1);
    assert.equal(delta.moduleStateGrowth![0]!.file, "src/small.ts");
    assert.deepEqual(delta.moduleStateGrowth![0]!.addedNames, ["CACHED_A", "CACHED_B"]);

    // 4. When typescript is unavailable, computeFileHealthDelta still reports file bloat and skips module-state cleanly.
    const bloated = Array.from({ length: 850 }, (_, i) => `export const x${i} = ${i};`).join("\n") + "\n";
    writeFileSync(join(root, "src/small.ts"), bloated);
    const noTs = computeFileHealthDelta(root, ["src/small.ts"], new Map([["src/small.ts", "export const start = 1;\n"]]), { tsOverride: null });
    assert.equal(noTs.fileBloat.length, 1);
    assert.equal(noTs.fileBloat[0]!.beforeLines, 1);
    assert.equal(noTs.fileBloat[0]!.afterLines, 850);
    assert.deepEqual(noTs.moduleStateGrowth, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("computeBoundaryDelta and CI report surface single-file bloat growth and mutable module-level state proliferation while ignoring test files", () => {
  const initialLines = Array.from({ length: 760 }, (_, i) => `export const c${i} = ${i};`).join("\n") + "\n";
  const root = makeGitRepo({
    "coherence.config.json": JSON.stringify({ name: "health-fixture", language: "typescript" }),
    "src/Project.spec.md": "# Health Fixture\n\nRoot.\n",
    "src/core/Core.spec.md": "# Core\n\nCore.\n",
    "src/core/hub.ts": initialLines,
    "src/app/App.spec.md": "# App\n\nApp.\n",
    "src/app/index.ts": 'import { c0 } from "../core/hub.ts";\nexport const x = c0;\n',
  });

  try {
    const extraLines = [
      "let activeRunner: unknown = undefined;",
      "const PLUGIN_CACHE = new Map<string, unknown>();",
      "const hooksByRoot = new Map<string, string[]>();",
      'export function record(k: string) { PLUGIN_CACHE.set(k, 1); hooksByRoot.set(k, []); }',
      ...Array.from({ length: 90 }, (_, i) => `export const extra${i} = ${i};`),
    ].join("\n");
    writeFileSync(join(root, "src/core/hub.ts"), `${initialLines}${extraLines}\n`);
    writeFileSync(
      join(root, "src/core/hub.test.ts"),
      [
        "let t1 = 1;",
        "const t2 = new Map();",
        "t2.set('a', 1);",
        ...Array.from({ length: 950 }, (_, i) => `const line${i} = ${i};`),
      ].join("\n"),
    );

    const delta = computeBoundaryDelta(root, "HEAD", ["src/core/hub.ts", "src/core/hub.test.ts"]);
    assert.ok(delta !== undefined, "delta should be computed");
    assert.equal(delta.fileBloat?.length, 1);
    assert.equal(delta.fileBloat![0]!.file, "src/core/hub.ts");
    assert.equal(delta.fileBloat![0]!.beforeLines, 760);
    assert.equal(delta.fileBloat![0]!.afterLines, 854);

    assert.equal(delta.moduleStateGrowth?.length, 1);
    assert.equal(delta.moduleStateGrowth![0]!.file, "src/core/hub.ts");
    assert.deepEqual(delta.moduleStateGrowth![0]!.addedNames, ["PLUGIN_CACHE", "activeRunner", "hooksByRoot"]);

    const cliLine = formatBoundaryDelta(delta);
    assert.match(cliLine, /file bloat: src\/core\/hub\.ts/);
    assert.match(cliLine, /module state: src\/core\/hub\.ts/);

    const model = loadSpecModel(root);
    const projectReport: ProjectReport = {
      name: ".",
      model,
      runs: [],
      gaps: { gaps: [] },
      baselined: new Set(),
      delta: {
        base: delta.base,
        fileBloat: delta.fileBloat,
        moduleStateGrowth: delta.moduleStateGrowth,
      },
    };
    const rendered = renderReport([projectReport], "ci-1", undefined);
    assert.match(rendered.markdown, /Single-file growth above ceiling: `src\/core\/hub\.ts`/);
    assert.match(rendered.markdown, /Mutable module-level state grew: `src\/core\/hub\.ts`/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
