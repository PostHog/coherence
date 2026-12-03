import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { before, describe, test } from "node:test";
import { startParsers } from "../plugins/syntax-trees.ts";
import { loadSpecModel } from "../spec/model.ts";
import { parseSpec } from "../spec/grammar.ts";
import { adviceForProvider, ADVICE_VERSION, type AdviceIndex } from "../readings/mirrors/advice.ts";
import { runHook } from "../lifecycle/hook.ts";
import { computeMass, formatMass } from "./mass.ts";
import {
  analyzeBoundaries,
  boundariesCommand,
  checkBoundaryWrites,
  detectSplitClusters,
  formatBoundaries,
  readBoundaryBaseline,
  recordBoundaryBaseline,
} from "./boundaries.ts";

function makeTree(files: Record<string, string>, gitInit = false): string {
  const dir = mkdtempSync(join(tmpdir(), "coherence-boundaries-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  if (gitInit) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  }
  return dir;
}

function captureIo(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { cwd, out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    out: () => out.join("\n"),
    err: () => err.join("\n"),
  };
}

before(async () => {
  await startParsers();
});

describe("spec grammar & model: ## layers, layer:, exposes:", () => {
  test("parses and validates layers, component layer, and exposes cleanly", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "App.spec.md": [
        "# App",
        "",
        "Sample layered app.",
        "",
        "## layers",
        "- core: shared utilities with no upward reliance",
        "- engine -> core: domain engines",
        "- app -> engine, core: top-level entrypoints",
        "",
        "## invariants",
        "",
      ].join("\n"),
      "src/core/Core.spec.md": "# Core\n\nShared core.\nlayer: core\n\n## invariants\n",
      "src/core/util.ts": "export const VERSION = 1;\n",
      "src/engine/Engine.spec.md": "# Engine\n\nDomain engine.\nlayer: engine\nexposes: api.ts\n\n## invariants\n",
      "src/engine/api.ts": 'import { VERSION } from "../core/util.ts";\nexport const run = () => VERSION;\n',
      "src/engine/internal.ts": "export const secret = 42;\n",
      "src/app/App.spec.md": "# AppShell\n\nTop shell.\nlayer: app\n\n## invariants\n",
      "src/app/main.ts": 'import { run } from "../engine/api.ts";\nexport const main = () => run();\n',
    });
    try {
      const model = loadSpecModel(dir);
      assert.deepEqual(model.problems, []);
      assert.equal(model.layers?.length, 3);
      assert.deepEqual(model.layers?.map((l) => [l.name, l.allows]), [
        ["core", []],
        ["engine", ["core"]],
        ["app", ["engine", "core"]],
      ]);
      const engine = model.components.find((c) => c.folder === "src/engine");
      assert.equal(engine?.layer, "engine");
      assert.deepEqual(engine?.exposes, ["api.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects ## layers outside entry spec, cyclic layer declarations, unknown layer, and missing exposes", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "App.spec.md": [
        "# App",
        "",
        "Sample.",
        "",
        "## layers",
        "- a -> b: layer a",
        "- b -> a, ghost: layer b",
        "",
        "## invariants",
        "",
      ].join("\n"),
      "src/sub/Sub.spec.md": [
        "# Sub",
        "",
        "Sub component.",
        "layer: unknown",
        "exposes: missing.ts, ../escape.ts",
        "",
        "## layers",
        "- rogue: not allowed here",
        "",
        "## invariants",
        "",
      ].join("\n"),
      "src/sub/real.ts": "export const x = 1;\n",
    });
    try {
      const model = loadSpecModel(dir);
      const msgs = model.problems.map((p) => p.message);
      assert.ok(msgs.some((m) => m.includes('allows "ghost"')), `expected unknown target problem, got: ${msgs.join(" | ")}`);
      assert.ok(msgs.some((m) => m.includes("## layers contains a cycle")), `expected layer cycle problem, got: ${msgs.join(" | ")}`);
      assert.ok(msgs.some((m) => m.includes("layers are declared in the entry spec only")), `expected entry-only problem, got: ${msgs.join(" | ")}`);
      assert.ok(msgs.some((m) => m.includes('layer: names "unknown"')), `expected unknown layer problem, got: ${msgs.join(" | ")}`);
      assert.ok(msgs.some((m) => m.includes('exposes: "missing.ts" names no file')), `expected missing exposes problem, got: ${msgs.join(" | ")}`);
      assert.ok(msgs.some((m) => m.includes('exposes: "../escape.ts" must be a file path inside this component')), `expected escape problem, got: ${msgs.join(" | ")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("self-referencing layer bullet is flagged by parser", () => {
    const parsed = parseSpec("# App\n\nIntent.\n\n## layers\n- core -> core: bad\n\n## invariants\n", "App.spec.md");
    assert.ok(parsed.problems.some((p) => p.message.includes("cannot list itself")));
  });
});

describe("component boundaries: cycles, layers, exposed surfaces, and shrink-only baseline", () => {
  test("detects component-level cycles even with zero file-level cycle and zero layer config", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "src/alpha/Alpha.spec.md": "# Alpha\n\nAlpha component.\n\n## invariants\n",
      "src/alpha/a1.ts": 'import { b1 } from "../beta/b1.ts";\nexport const a1 = () => b1();\n',
      "src/alpha/a2.ts": "export const a2 = () => 1;\n",
      "src/beta/Beta.spec.md": "# Beta\n\nBeta component.\n\n## invariants\n",
      "src/beta/b1.ts": "export const b1 = () => 2;\n",
      "src/beta/b2.ts": 'import { a2 } from "../alpha/a2.ts";\nexport const b2 = () => a2();\n',
    });
    try {
      const report = analyzeBoundaries(dir);
      assert.equal(report.cycles.length, 1);
      assert.deepEqual(report.cycles[0]!.components, ["src/alpha", "src/beta"]);
      assert.equal(report.unbaselined, 2);
      assert.deepEqual(
        report.findings.map((f) => f.key),
        [
          "cycle:src/alpha/a1.ts->src/beta/b1.ts",
          "cycle:src/beta/b2.ts->src/alpha/a2.ts",
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces declared layer direction and exposes: surface", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "Root.spec.md": [
        "# Root",
        "",
        "Layered root.",
        "",
        "## layers",
        "- core: bottom",
        "- engine -> core: middle",
        "- app -> engine, core: top",
        "",
        "## invariants",
        "",
      ].join("\n"),
      "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: core\n\n## invariants\n",
      "src/core/bad.ts": 'import { secret } from "../engine/internal.ts";\nexport const bad = () => secret;\n',
      "src/engine/Engine.spec.md": "# Engine\n\nEngine.\nlayer: engine\nexposes: api.ts\n\n## invariants\n",
      "src/engine/api.ts": "export const ok = 1;\n",
      "src/engine/internal.ts": "export const secret = 2;\n",
      "src/app/App.spec.md": "# App\n\nApp.\nlayer: app\n\n## invariants\n",
      "src/app/good.ts": 'import { ok } from "../engine/api.ts";\nexport const g = () => ok;\n',
      "src/app/reach.ts": 'import { secret } from "../engine/internal.ts";\nexport const r = () => secret;\n',
    });
    try {
      const report = analyzeBoundaries(dir);
      assert.equal(report.cycles.length, 0);
      const keys = report.findings.map((f) => f.key);
      assert.ok(keys.includes("layer:src/core/bad.ts->src/engine/internal.ts"));
      assert.ok(keys.includes("surface:src/core/bad.ts->src/engine/internal.ts"));
      assert.ok(keys.includes("surface:src/app/reach.ts->src/engine/internal.ts"));
      // Importing exposed engine/api.ts from app is clean
      assert.ok(!keys.some((k) => k.includes("src/app/good.ts")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shrink-only journal baseline freezes existing findings, catches new ones, and shrinks on cleanup", () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a1.ts": 'import { b1 } from "../b/b1.ts";\nexport const a1 = () => b1();\n',
        "src/a/a2.ts": "export const a2 = () => 1;\n",
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b1.ts": "export const b1 = () => 2;\n",
        "src/b/b2.ts": 'import { a2 } from "../a/a2.ts";\nexport const b2 = () => a2();\n',
      },
      true,
    );
    try {
      // Before baseline: boundaries exits 1
      const c1 = captureIo(dir);
      assert.equal(boundariesCommand(["--check"], c1.io), 1);

      // Take baseline in journal
      const raw = analyzeBoundaries(dir, { raw: true });
      const msg = recordBoundaryBaseline(dir, raw, { session: "sess-1", agent: "tester" });
      assert.match(msg, /Boundary baseline taken/);
      assert.equal(readBoundaryBaseline(dir)?.keys.size, 2);

      // After baseline: boundaries exits 0
      const c2 = captureIo(dir);
      assert.equal(boundariesCommand(["--check"], c2.io), 0);

      // Adding a new violating file fails immediately
      writeFileSync(join(dir, "src/b/b3.ts"), 'import { a2 } from "../a/a2.ts";\nexport const b3 = () => a2();\n');
      const afterNew = analyzeBoundaries(dir);
      assert.equal(afterNew.unbaselined, 1);
      assert.equal(afterNew.findings.find((f) => !f.baselined)?.key, "cycle:src/b/b3.ts->src/a/a2.ts");

      // Taking baseline again NEVER adds the new violation (shrink-only!)
      const msgSame = recordBoundaryBaseline(dir, analyzeBoundaries(dir, { raw: true }), { session: "sess-1", agent: "tester" });
      assert.match(msgSame, /unchanged/);
      assert.equal(readBoundaryBaseline(dir)?.keys.size, 2);

      // Remove b3 and break the cycle in b2 -> baseline reports 2 gone and shrinks to 0
      rmSync(join(dir, "src/b/b3.ts"));
      writeFileSync(join(dir, "src/b/b2.ts"), "export const b2 = () => 99;\n");
      const cleaned = analyzeBoundaries(dir);
      assert.equal(cleaned.unbaselined, 0);
      assert.equal(cleaned.baseline?.gone, 2);
      const shrunk = recordBoundaryBaseline(dir, analyzeBoundaries(dir, { raw: true }), { session: "sess-1", agent: "tester" });
      assert.match(shrunk, /shrunk/);
      assert.equal(readBoundaryBaseline(dir)?.keys.size, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cohesion readings: gravity wells & split clusters", () => {
  test("detects gravity wells on non-exposed non-bottom files and surfaces them in mass after unreached", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- core: base\n- service -> core: service\n\n## invariants\n",
      "src/core/Core.spec.md": "# Core\n\nBase.\nlayer: core\n\n## invariants\n",
      "src/core/base.ts": "export const BASE = 1;\n",
      "src/svc/Svc.spec.md": "# Svc\n\nService.\nlayer: service\nexposes: api.ts\n\n## invariants\n",
      "src/svc/api.ts": "export const API = 2;\n",
      "src/svc/helper.ts": "export const HELPER = 3;\n",
      "src/c1/C1.spec.md": "# C1\n\nC1.\n\n## invariants\n",
      "src/c1/f.ts": 'import { BASE } from "../core/base.ts";\nimport { API } from "../svc/api.ts";\nimport { HELPER } from "../svc/helper.ts";\nexport const x = BASE + API + HELPER;\n',
      "src/c2/C2.spec.md": "# C2\n\nC2.\n\n## invariants\n",
      "src/c2/f.ts": 'import { BASE } from "../core/base.ts";\nimport { API } from "../svc/api.ts";\nimport { HELPER } from "../svc/helper.ts";\nexport const x = BASE + API + HELPER;\n',
      "src/c3/C3.spec.md": "# C3\n\nC3.\n\n## invariants\n",
      "src/c3/f.ts": 'import { BASE } from "../core/base.ts";\nimport { API } from "../svc/api.ts";\nimport { HELPER } from "../svc/helper.ts";\nexport const x = BASE + API + HELPER;\n',
    });
    try {
      const report = analyzeBoundaries(dir);
      // Only src/svc/helper.ts is a gravity well: base.ts is in bottom layer, api.ts is exposed!
      assert.deepEqual(
        report.gravityWells.map((w) => [w.file, w.callers.length]),
        [["src/svc/helper.ts", 3]],
      );
      const mass = computeMass(dir);
      assert.equal(mass.gravityWells?.length, 1);
      const text = formatMass(mass);
      assert.ok(text.startsWith("unreached mass:"), "mass must still lead with unreached mass");
      assert.ok(text.includes("gravity wells"));
      assert.ok(text.includes("src/svc/helper.ts"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectSplitClusters separates two weakly-connected clusters and stays quiet on one cohesive cluster", () => {
    const clusterA = Array.from({ length: 6 }, (_, i) => `src/god/a${i}.ts`);
    const clusterB = Array.from({ length: 6 }, (_, i) => `src/god/b${i}.ts`);
    const pairs: [string, string][] = [];
    for (let i = 0; i < 6; i++) {
      for (let j = i + 1; j < 6; j++) {
        pairs.push([clusterA[i]!, clusterA[j]!]);
        pairs.push([clusterB[i]!, clusterB[j]!]);
      }
    }
    // Single bridge between the two halves
    pairs.push([clusterA[0]!, clusterB[0]!]);
    const split = detectSplitClusters("src/god", [...clusterA, ...clusterB], pairs);
    assert.ok(split !== undefined);
    assert.equal(split.clusters.length, 2);
    assert.ok(split.modularity >= 0.3);

    // Tightly connected single clique has Q ~ 0 and is NOT flagged
    const all = [...clusterA, ...clusterB];
    const dense: [string, string][] = [];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) dense.push([all[i]!, all[j]!]);
    }
    assert.equal(detectSplitClusters("src/dense", all, dense), undefined);
  });
});

describe("write-time steering hooks & layer-aware Mirrors advice", () => {
  test("PreToolUse warns before bad import lands, and SubagentStop refuses until fixed", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "Root.spec.md": [
          "# Root",
          "",
          "Layered project.",
          "",
          "## layers",
          "- core: shared primitives",
          "- app -> core: application",
          "",
          "## invariants",
          "",
        ].join("\n"),
        "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: core\n\n## invariants\n",
        "src/core/util.ts": "export const U = 1;\n",
        "src/app/App.spec.md": "# App\n\nApp.\nlayer: app\nexposes: api.ts\n\n## invariants\n",
        "src/app/api.ts": 'import { U } from "../core/util.ts";\nexport const run = () => U;\n',
        "src/app/secret.ts": "export const SECRET = 99;\n",
      },
      true,
    );
    try {
      // Seed cache cleanly
      const initial = analyzeBoundaries(dir);
      assert.equal(initial.unbaselined, 0);

      // 1. Orient announces declared layers and exposed surfaces
      const start = await runHook("SessionStart", { cwd: dir, session_id: "s-1" }, dir);
      assert.equal(start.exit, 0);
      assert.ok(start.stdout.includes("Boundaries: layers (core; app->core)"));
      assert.ok(start.stdout.includes("exposed surfaces: src/app (api.ts)"));

      // 2. PreToolUse fires BEFORE an upward import into src/app/secret.ts lands
      const pre = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-1",
          tool_name: "Edit",
          tool_input: {
            file_path: join(dir, "src/core/util.ts"),
            new_string: 'import { SECRET } from "../app/secret.ts";\nexport const U = SECRET;\n',
          },
        },
        dir,
      );
      assert.equal(pre.exit, 0);
      assert.ok(pre.stdout.includes("Boundary (cycle):"), `expected cycle warning, got: ${pre.stdout}`);
      assert.ok(pre.stdout.includes("Boundary (layer):"), `expected layer warning, got: ${pre.stdout}`);
      assert.ok(pre.stdout.includes("Boundary (surface):"), `expected surface warning, got: ${pre.stdout}`);

      // 3. If the subagent ignores PreToolUse and writes the bad import anyway, SubagentStop refuses (exit 2)
      writeFileSync(join(dir, "src/core/util.ts"), 'import { SECRET } from "../app/secret.ts";\nexport const U = SECRET;\n');
      const refused = await runHook("SubagentStop", { cwd: dir, session_id: "s-1", agent_type: "subagent" }, dir);
      assert.equal(refused.exit, 2);
      assert.ok(refused.stderr.includes("Boundaries:"));
      assert.ok(refused.stderr.includes("[layer]"));

      // 4. Once the subagent fixes the import, SubagentStop passes (exit 0)
      writeFileSync(join(dir, "src/core/util.ts"), "export const U = 2;\n");
      const ok = await runHook("SubagentStop", { cwd: dir, session_id: "s-1", agent_type: "subagent" }, dir);
      assert.equal(ok.exit, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Mirrors write-time advice promotes downward instead of advising upward, cyclic, or internal imports", () => {
    const index: AdviceIndex = {
      version: ADVICE_VERSION,
      commit: "abc",
      at: "2026-12-03T00:00:00Z",
      importExtension: true,
      testFolders: [],
      quiet: [],
      constants: [{ name: "RETRY_HEADER", file: "src/app/internal.ts", line: 3, exported: true, value: "x-coherence-retry-token", copies: [] }],
      lists: [],
      rules: [],
      parsers: [],
      boundaries: {
        layers: { core: [], app: ["core"] },
        components: [
          { folder: "src/core", layer: "core" },
          { folder: "src/app", layer: "app", exposes: ["api.ts"] },
        ],
        componentImports: { "src/app": ["src/core"] },
      },
    };
    // Core writes the same literal that currently lives in src/app/internal.ts -> must advise promoting downward, NEVER importing from src/app
    const advice = adviceForProvider({ root: ".", index, file: "src/core/http.ts", text: 'const H = "x-coherence-retry-token";\n' });
    assert.equal(advice.length, 1);
    assert.ok(advice[0]!.text.includes("promote `RETRY_HEADER`"), `expected promote guidance, got: ${advice[0]!.text}`);
    assert.ok(!advice[0]!.text.includes("Reuse it: import"), `must never tell lower layer to import upward: ${advice[0]!.text}`);

    // Component-cycle case (no layers declared, only componentImports: src/app already imports src/core)
    const indexCycle: AdviceIndex = {
      ...index,
      boundaries: {
        components: [{ folder: "src/core" }, { folder: "src/app" }],
        componentImports: { "src/app": ["src/core"] },
      },
    };
    const cycleAdvice = adviceForProvider({ root: ".", index: indexCycle, file: "src/core/http.ts", text: 'const H = "x-coherence-retry-token";\n' });
    assert.equal(cycleAdvice.length, 1);
    assert.ok(cycleAdvice[0]!.text.includes("component cycle"), `expected component cycle guidance, got: ${cycleAdvice[0]!.text}`);

    // Now test exposed surface rule when a sibling component in an allowed layer duplicates a literal in src/app/internal.ts
    const indexSurface: AdviceIndex = {
      ...index,
      boundaries: {
        layers: { core: [], app: ["core"], shell: ["app", "core"] },
        components: [
          { folder: "src/core", layer: "core" },
          { folder: "src/app", layer: "app", exposes: ["api.ts"] },
          { folder: "src/shell", layer: "shell" },
        ],
        componentImports: { "src/app": ["src/core"] },
      },
    };
    const surfaceAdvice = adviceForProvider({ root: ".", index: indexSurface, file: "src/shell/cli.ts", text: 'const H = "x-coherence-retry-token";\n' });
    assert.equal(surfaceAdvice.length, 1);
    assert.ok(surfaceAdvice[0]!.text.includes("internal to src/app"), `expected exposed surface guidance, got: ${surfaceAdvice[0]!.text}`);
  });

  test("checkBoundaryWrites catches mutual cycles created across two newly written files in one batch", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
      "src/a/a.ts": "export const A = 1;\n",
      "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
      "src/b/b.ts": "export const B = 2;\n",
    });
    try {
      const findings = checkBoundaryWrites(dir, [
        { file: "src/a/a.ts", text: 'import { B } from "../b/b.ts";\nexport const A = B;\n' },
        { file: "src/b/b.ts", text: 'import { A } from "../a/a.ts";\nexport const B = A;\n' },
      ]);
      assert.equal(findings.length, 2);
      assert.ok(findings.every((f) => f.kind === "cycle"));
      assert.ok(formatBoundaries(analyzeBoundaries(dir)).includes("boundaries:"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
