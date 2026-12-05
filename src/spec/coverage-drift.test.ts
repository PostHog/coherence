import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import {
  decisionsCoveringComponents,
  detectSpecCoverageDrift,
  exportedRuntimeNames,
  formatSpecCoverageDrift,
  SPEC_COVERAGE_MAX_EXPORT_FILES,
} from "./coverage-drift.ts";
import { loadSpecModel } from "./model.ts";
import { renderReport, type ProjectReport } from "../lifecycle/ci-report.ts";
import { DEFAULT_CONTRIBUTORS, runHook } from "../lifecycle/hook.ts";
import { startParsers } from "../plugins/syntax-trees.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

before(async () => {
  await startParsers();
});

function makeGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "coherence-spec-drift-"));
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

test("coverage-drift.ts has zero static runtime import of typescript and falls back cleanly when typescript is absent", () => {
  const src = readFileSync(resolve(HERE, "coverage-drift.ts"), "utf8");
  assert.doesNotMatch(src, /^\s*import\s+(?!type\b).*["']typescript["']/m, "must not statically import typescript at runtime");
  const sample = [
    "export interface OnlyType { a: number }",
    "export type Alias = string;",
    "export const PLAIN_CONST = 42;",
    "export function alpha() { return 1; }",
    "export async function beta() { return 2; }",
    "export class Gamma {}",
    "export const delta = () => 4;",
  ].join("\n");
  assert.deepEqual([...exportedRuntimeNames("src/core/runtime.ts", sample)].sort(), ["Gamma", "alpha", "beta", "delta"]);
  assert.deepEqual([...exportedRuntimeNames("src/core/runtime.ts", sample, null)].sort(), ["Gamma", "alpha", "beta", "delta"]);
});

test("renaming (git mv) or splitting a large file within the same component nets to zero drift", () => {
  const fns = Array.from({ length: 200 }, (_, i) => `export function fn${i}(): number { return ${i}; }`);
  const root = makeGitRepo({
    "coherence.config.json": JSON.stringify({ name: "refactor-fixture", language: "typescript" }),
    "src/Project.spec.md": "# Refactor Fixture\n\nRoot spec.\n",
    "src/core/Core.spec.md": "# Core\n\nCore component.\n",
    "src/core/big.ts": `${fns.join("\n")}\n`,
    "src/core/split-src.ts": `${fns.join("\n")}\n`,
    "src/core/bash-mv-old.ts": `${fns.join("\n")}\n`,
    "src/core/committed-unchanged.ts": `${fns.join("\n")}\n`,
  });

  try {
    const model = loadSpecModel(root);

    // 1. Rename a 200-export / 200-line file via git mv -> 0 drift.
    const mv = spawnSync("git", ["mv", "src/core/big.ts", "src/core/big-renamed.ts"], { cwd: root, encoding: "utf8" });
    assert.equal(mv.status, 0, mv.stderr);

    // 2. Move all 200 functions from split-src.ts into a brand-new split-dst.ts inside src/core -> net 0 exports, net 0 lines!
    writeFileSync(join(root, "src/core/split-src.ts"), "export { fn0 } from './split-dst.ts';\n");
    writeFileSync(join(root, "src/core/split-dst.ts"), `${fns.join("\n")}\n`);

    const drift = detectSpecCoverageDrift(root, {
      changedFiles: ["src/core/big-renamed.ts", "src/core/split-src.ts", "src/core/split-dst.ts"],
      model,
    });
    assert.deepEqual(drift, [], "renaming and splitting within a component must report zero net drift");

    // 3. Simulating Write new file + Bash rm old file (only the new file appears in sessionPatch / changedFiles!) -> still nets to 0 drift.
    rmSync(join(root, "src/core/bash-mv-old.ts"));
    writeFileSync(join(root, "src/core/bash-mv-new.ts"), `${fns.join("\n")}\n`);
    const bashMoveDrift = detectSpecCoverageDrift(root, {
      changedFiles: ["src/core/bash-mv-new.ts"],
      model,
    });
    assert.deepEqual(bashMoveDrift, [], "Write + Bash rm move must include working-tree deletions in the touched component and net to zero");

    // 4. Unchanged committed files passed in changedFiles (e.g. from earlier session trace) must NOT be counted as untracked new files.
    const committedOnly = detectSpecCoverageDrift(root, { changedFiles: ["src/core/committed-unchanged.ts"], model });
    assert.deepEqual(committedOnly, [], "unchanged committed files in changedFiles must not be misread as untracked new files");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectSpecCoverageDrift excludes tests, .d.ts, default generated/fixture paths, and scopes decision silencing to the target component", () => {
  // Intentionally omit `ignore` from coherence.config.json to prove default fixture/generated exclusions hold out of the box.
  const root = makeGitRepo({
    "coherence.config.json": JSON.stringify({ name: "drift-fixture", language: "typescript" }),
    "src/Project.spec.md": "# Drift Fixture\n\nRoot spec.\n",
    "src/core/Core.spec.md": "# Core\n\nCore component.\n",
    "src/core/index.ts": "export function existing(): number { return 1; }\n",
    "src/other/Other.spec.md": "# Other\n\nOther component.\n",
    "src/other/index.ts": "export const other = 1;\n",
    "src/plugins/Plugins.spec.md": "# Plugins\n\nPlugin component.\n",
    "src/plugins/sample/plugin.json": JSON.stringify({ name: "sample", version: "0.1.0", pluginApi: 6, provides: { language: "toy" } }),
  });

  try {
    const model = loadSpecModel(root);

    // 1. Small fix + test files (TS, Python tests/, Kotlin/Java/Swift/Ruby) + .d.ts + generated code + fixture plugin.json (with NO ignore config) -> silent.
    writeFileSync(join(root, "src/core/index.ts"), "export function existing(): number { return 2; }\nexport function helper(): number { return 3; }\n");
    writeFileSync(join(root, "src/core/index.test.ts"), Array.from({ length: 200 }, (_, i) => `export function t${i}() {}`).join("\n"));
    writeFileSync(join(root, "src/core/types.d.ts"), Array.from({ length: 200 }, (_, i) => `export declare function d${i}(): void;`).join("\n"));
    writeFileSync(join(root, "src/core/schema.generated.ts"), Array.from({ length: 200 }, (_, i) => `export function g${i}() {}`).join("\n"));
    mkdirSync(join(root, "src/core/tests"), { recursive: true });
    writeFileSync(join(root, "src/core/tests/test_a.py"), Array.from({ length: 200 }, (_, i) => `def f${i}(): pass`).join("\n"));
    writeFileSync(join(root, "src/core/FooTest.kt"), Array.from({ length: 200 }, (_, i) => `fun t${i}() {}`).join("\n"));
    mkdirSync(join(root, "src/generated"), { recursive: true });
    writeFileSync(join(root, "src/generated/gen.ts"), Array.from({ length: 200 }, (_, i) => `export function g${i}() {}`).join("\n"));
    mkdirSync(join(root, "src/plugins/fixtures/fake"), { recursive: true });
    writeFileSync(
      join(root, "src/plugins/fixtures/fake/plugin.json"),
      JSON.stringify({ name: "fake", version: "0.1.0", pluginApi: 6, contributes: { hooks: true } }),
    );
    assert.deepEqual(
      detectSpecCoverageDrift(root, {
        changedFiles: [
          "src/core/index.ts",
          "src/core/index.test.ts",
          "src/core/types.d.ts",
          "src/core/schema.generated.ts",
          "src/core/tests/test_a.py",
          "src/core/FooTest.kt",
          "src/generated/gen.ts",
          "src/plugins/fixtures/fake/plugin.json",
        ],
        model,
      }),
      [],
      "tests, .d.ts, default generated dirs/files, and fixture manifests must stay quiet even with default config",
    );

    // 2. Adding >=3 net new exported runtime symbols in src/core -> flagged.
    writeFileSync(
      join(root, "src/core/index.ts"),
      [
        "export function existing(): number { return 2; }",
        "export function one(): number { return 1; }",
        "export function two(): number { return 2; }",
        "export class Three {}",
      ].join("\n") + "\n",
    );
    const exportDrift = detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model });
    assert.equal(exportDrift.length, 1);
    assert.equal(exportDrift[0]!.component, "src/core");
    assert.equal(exportDrift[0]!.newExports, 3);
    assert.match(formatSpecCoverageDrift(exportDrift), /src\/core \(\+3 exports/);

    // 3. Unrelated decision (`about: ["src/other"]`) must NOT silence src/core.
    mkdirSync(join(root, ".coherence", "journal"), { recursive: true });
    const journalPath = ".coherence/journal/sess-1.jsonl";
    writeFileSync(
      join(root, journalPath),
      `${JSON.stringify({ id: "d-11111111", kind: "decision", at: "2026-12-05T00:00:00.000Z", session: "sess-1", agent: "main", chose: "other", over: "none", because: "unrelated", about: ["src/other"] })}\n`,
    );
    const unrelatedSessionCovered = decisionsCoveringComponents(root, { session: "sess-1" });
    const unrelatedCiCovered = decisionsCoveringComponents(root, { changedFiles: [journalPath] });
    assert.equal(detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model, coveredComponents: unrelatedSessionCovered }).length, 1);
    assert.equal(detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model, coveredComponents: unrelatedCiCovered }).length, 1);

    // 4. Component-scoped decision (`about: ["src/core"]`) silences src/core consistently in BOTH Stop and CI report.
    writeFileSync(
      join(root, journalPath),
      `${JSON.stringify({ id: "d-22222222", kind: "decision", at: "2026-12-05T00:00:00.000Z", session: "sess-1", agent: "main", chose: "core surface", over: "none", because: "planned", about: ["src/core"] })}\n`,
    );
    const scopedSessionCovered = decisionsCoveringComponents(root, { session: "sess-1" });
    const scopedCiCovered = decisionsCoveringComponents(root, { changedFiles: [journalPath] });
    assert.deepEqual(detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model, coveredComponents: scopedSessionCovered }), []);
    assert.deepEqual(detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model, coveredComponents: scopedCiCovered }), []);

    // 5. Updating Core.spec.md in the same diff also silences the drift item.
    assert.deepEqual(detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts", "src/core/Core.spec.md"], model }), []);

    // 6. Adding a new plugin capability in a non-ignored plugin.json without updating Plugins.spec.md -> flagged.
    writeFileSync(
      join(root, "src/plugins/sample/plugin.json"),
      JSON.stringify({ name: "sample", version: "0.1.0", pluginApi: 6, provides: { language: "toy" }, contributes: { hooks: true } }),
    );
    const capDrift = detectSpecCoverageDrift(root, { changedFiles: ["src/plugins/sample/plugin.json"], model });
    assert.equal(capDrift.length, 1);
    assert.deepEqual(capDrift[0]!.newCapabilities, ["contributes.hooks"]);

    // 7. CI report renders the advisory line inside Coherence delta without failing.
    const report: ProjectReport = {
      name: ".",
      model,
      runs: [],
      gaps: { gaps: [] },
      baselined: new Set(),
      delta: { base: "abcdef1234", specCoverageDrift: exportDrift },
    };
    const rendered = renderReport([report], "ci-1", undefined);
    assert.match(rendered.markdown, /Coherence delta/);
    assert.match(rendered.markdown, /Uncovered new runtime surface: src\/core/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("spec-coverage-drift runs as an isolated non-enforcing contributor on Stop only (never on SubagentStop) and respects the large-diff export cap", async () => {
  const contrib = DEFAULT_CONTRIBUTORS.find((c) => c.id === "spec-coverage-drift");
  assert.ok(contrib !== undefined, "spec-coverage-drift must be its own contributor in DEFAULT_CONTRIBUTORS");
  assert.deepEqual([...contrib.events], ["Stop"]);
  assert.equal(contrib.enforces, false);

  const root = makeGitRepo({
    "coherence.config.json": JSON.stringify({ name: "stop-only-fixture", language: "typescript" }),
    "src/Project.spec.md": "# Stop Only Fixture\n\nRoot.\n",
    "src/core/Core.spec.md": "# Core\n\nCore.\n",
    "src/core/index.ts": "export function init(): number { return 1; }\n",
  });

  try {
    writeFileSync(
      join(root, "src/core/index.ts"),
      [
        "export function init(): number { return 1; }",
        "export function a(): number { return 1; }",
        "export function b(): number { return 2; }",
        "export function c(): number { return 3; }",
      ].join("\n") + "\n",
    );

    const stopOut = await runHook("Stop", { cwd: root, session_id: "stop-drift-sess" }, root);
    assert.equal(stopOut.exit, 0);
    assert.match(stopOut.stdout, /Uncovered new runtime surface: src\/core/);

    const subOut = await runHook("SubagentStop", { cwd: root, session_id: "sub-drift-sess", agent_type: "subagent" }, root);
    assert.equal(subOut.exit, 0, "SubagentStop must never refuse on advisory spec-coverage drift");
    assert.doesNotMatch(subOut.stdout + subOut.stderr, /Uncovered new runtime surface/, "SubagentStop must not emit Stop-only drift advice");

    // Exceeding SPEC_COVERAGE_MAX_EXPORT_FILES skips per-file export parsing and relies on single numstat lines.
    const manyFiles: string[] = [];
    for (let i = 0; i < SPEC_COVERAGE_MAX_EXPORT_FILES + 5; i++) {
      const rel = `src/core/m${i}.ts`;
      writeFileSync(join(root, rel), `export function f${i}() { return ${i}; }\n`);
      manyFiles.push(rel);
    }
    const model = loadSpecModel(root);
    const capped = detectSpecCoverageDrift(root, { changedFiles: manyFiles, model });
    assert.deepEqual(capped, [], "above export-file cap, 45 1-line files stay under the 150-line numstat threshold and skip export parsing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
