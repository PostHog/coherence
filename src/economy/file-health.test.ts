import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computeBoundaryDelta, formatBoundaryDelta } from "./boundaries.ts";
import { moduleLevelMutableStores } from "./file-health.ts";
import { renderReport, type ProjectReport } from "../lifecycle/ci-report.ts";
import { loadSpecModel } from "../spec/model.ts";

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

test("moduleLevelMutableStores detects top-level let and mutable collections while ignoring constants, frozen values, perProcess, and locals", () => {
  const found = moduleLevelMutableStores(
    "src/plugins/state.ts",
    [
      'const ALLOWED_ROLES = new Set(["a", "b"]);',
      "const FROZEN = Object.freeze({});",
      "const SCOPED = perProcess(() => new Map());",
      "const CONST_ARR = [] as const;",
      "let activeSink = undefined;",
      "const byRoot = new Map<string, string>();",
      "const seen = new Set<string>();",
      "const cache: string[] = [];",
      "export function work() { let local = 1; const localMap = new Map(); return local + localMap.size; }",
    ].join("\n"),
  );
  assert.deepEqual([...found].sort(), ["activeSink", "byRoot", "cache", "seen"]);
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
    // Grow src/core/hub.ts across 800 lines (+90 lines) and add 3 mutable module stores;
    // also add a huge test file with mutable state that must be ignored.
    const extraLines = [
      "let activeRunner: unknown = undefined;",
      "const pluginCache = new Map<string, unknown>();",
      "const hooksByRoot = new Map<string, string[]>();",
      ...Array.from({ length: 90 }, (_, i) => `export const extra${i} = ${i};`),
    ].join("\n");
    writeFileSync(join(root, "src/core/hub.ts"), `${initialLines}${extraLines}\n`);
    writeFileSync(
      join(root, "src/core/hub.test.ts"),
      [
        "let t1 = 1;",
        "const t2 = new Map();",
        "const t3 = new Set();",
        ...Array.from({ length: 950 }, (_, i) => `const line${i} = ${i};`),
      ].join("\n"),
    );

    const delta = computeBoundaryDelta(root, "HEAD", ["src/core/hub.ts", "src/core/hub.test.ts"]);
    assert.ok(delta !== undefined, "delta should be computed");
    assert.equal(delta.fileBloat?.length, 1);
    assert.equal(delta.fileBloat![0]!.file, "src/core/hub.ts");
    assert.ok(delta.fileBloat![0]!.afterLines >= 850);

    assert.equal(delta.moduleStateGrowth?.length, 1);
    assert.equal(delta.moduleStateGrowth![0]!.file, "src/core/hub.ts");
    assert.deepEqual(delta.moduleStateGrowth![0]!.addedNames, ["activeRunner", "hooksByRoot", "pluginCache"]);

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
