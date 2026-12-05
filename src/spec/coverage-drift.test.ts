import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectSpecCoverageDrift, exportedRuntimeNames, formatSpecCoverageDrift } from "./coverage-drift.ts";
import { loadSpecModel } from "./model.ts";
import { renderReport, type ProjectReport } from "../lifecycle/ci-report.ts";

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

test("exportedRuntimeNames finds exported functions, classes, and arrow functions while ignoring type-only exports", () => {
  const names = exportedRuntimeNames(
    "src/core/runtime.ts",
    [
      "export interface OnlyType { a: number }",
      "export type Alias = string;",
      "export const PLAIN_CONST = 42;",
      "export function alpha() { return 1; }",
      "export async function beta() { return 2; }",
      "export class Gamma {}",
      "export const delta = () => 4;",
    ].join("\n"),
  );
  assert.deepEqual([...names].sort(), ["Gamma", "alpha", "beta", "delta"]);
});

test("detectSpecCoverageDrift flags uncovered new exports, large line additions, and new plugin capabilities, and stays silent when covered or small", () => {
  const root = makeGitRepo({
    "coherence.config.json": JSON.stringify({ name: "drift-fixture", language: "typescript" }),
    "src/Project.spec.md": "# Drift Fixture\n\nRoot spec.\n",
    "src/core/Core.spec.md": "# Core\n\nCore component.\n",
    "src/core/index.ts": "export function existing(): number { return 1; }\n",
    "src/plugins/Plugins.spec.md": "# Plugins\n\nPlugin component.\n",
    "src/plugins/sample/plugin.json": JSON.stringify({ name: "sample", version: "0.1.0", pluginApi: 6, provides: { language: "toy" } }),
  });

  try {
    const model = loadSpecModel(root);

    // 1. Small bug fix (<3 new exports, <150 lines) + test file -> silent.
    writeFileSync(join(root, "src/core/index.ts"), "export function existing(): number { return 2; }\nexport function helper(): number { return 3; }\n");
    writeFileSync(join(root, "src/core/index.test.ts"), Array.from({ length: 200 }, (_, i) => `export function t${i}() {}`).join("\n"));
    assert.deepEqual(
      detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts", "src/core/index.test.ts"], model }),
      [],
      "small edit and test-only growth must stay quiet",
    );

    // 2. Adding >=3 new exported runtime symbols without touching Core.spec.md -> flagged.
    writeFileSync(
      join(root, "src/core/index.ts"),
      [
        "export function existing(): number { return 2; }",
        "export function one(): number { return 1; }",
        "export function two(): number { return 2; }",
        "export class Three {}",
      ].join("\n"),
    );
    const exportDrift = detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model });
    assert.equal(exportDrift.length, 1);
    assert.equal(exportDrift[0]!.component, "src/core");
    assert.equal(exportDrift[0]!.newExports, 3);
    assert.match(formatSpecCoverageDrift(exportDrift), /src\/core \(\+3 exports/);

    // 3. Updating Core.spec.md in the same diff silences the drift item.
    assert.deepEqual(
      detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts", "src/core/Core.spec.md"], model }),
      [],
      "updating the component spec covers the new surface",
    );

    // 4. Recording a session decision also silences the drift item.
    assert.deepEqual(
      detectSpecCoverageDrift(root, { changedFiles: ["src/core/index.ts"], model, hasSessionDecision: true }),
      [],
      "recording a session decision covers the change",
    );

    // 5. Adding a new plugin capability in plugin.json without updating Plugins.spec.md -> flagged.
    writeFileSync(
      join(root, "src/plugins/sample/plugin.json"),
      JSON.stringify({ name: "sample", version: "0.1.0", pluginApi: 6, provides: { language: "toy" }, contributes: { hooks: true } }),
    );
    const capDrift = detectSpecCoverageDrift(root, { changedFiles: ["src/plugins/sample/plugin.json"], model });
    assert.equal(capDrift.length, 1);
    assert.deepEqual(capDrift[0]!.newCapabilities, ["contributes.hooks"]);

    // 6. CI report renders the advisory line inside Coherence delta without failing the verdict.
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
