import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { before, describe, test } from "node:test";
import { startParsers } from "../plugins/syntax-trees.ts";
import { loadSpecModel } from "../spec/model.ts";
import { parseSpec } from "../spec/grammar.ts";
import { adviceForProvider, ADVICE_VERSION, type AdviceIndex } from "../readings/mirrors/advice.ts";
import { readMirrors } from "../readings/mirrors/mirrors.ts";
import { decide, retract } from "../journal/verbs.ts";
import { runHook } from "../lifecycle/hook.ts";
import { computeMass, formatMass } from "./mass.ts";
import {
  analyzeBoundaries,
  BASELINE_FILE,
  boundariesCommand,
  checkBoundaryWrites,
  computeBoundaryDelta,
  detectSplitClusters,
  formatBoundaries,
  loadBoundaryCache,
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
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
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

      // Take baseline in journal + .coherence/boundaries-baseline.json (cycles freeze by component pair)
      const raw = analyzeBoundaries(dir, { raw: true });
      const msg = recordBoundaryBaseline(dir, raw, { session: "sess-1", agent: "tester" });
      assert.match(msg, /Boundary baseline taken/);
      assert.equal(existsSync(join(dir, BASELINE_FILE)), true);
      assert.equal(readBoundaryBaseline(dir)?.keys.size, 2);

      // After baseline: boundaries exits 0 and --raw does not clobber the cached baseline
      const c2 = captureIo(dir);
      assert.equal(boundariesCommand(["--check"], c2.io), 0);
      assert.equal(loadBoundaryCache(dir)?.baseline.length, 2);
      const cRaw = captureIo(dir);
      assert.equal(boundariesCommand(["--raw"], cRaw.io), 1);
      assert.equal(loadBoundaryCache(dir)?.baseline.length, 2, "--raw must not wipe cached baseline");

      // Adding another file inside the ALREADY-baselined component pair (b -> a) does not block feature work
      writeFileSync(join(dir, "src/b/b3.ts"), 'import { a2 } from "../a/a2.ts";\nexport const b3 = () => a2();\n');
      assert.equal(analyzeBoundaries(dir).unbaselined, 0);

      // Introducing a NEW cyclic component pair (src/c <-> src/a) fails immediately
      mkdirSync(join(dir, "src/c"), { recursive: true });
      writeFileSync(join(dir, "src/c/C.spec.md"), "# C\n\nC.\n\n## invariants\n");
      writeFileSync(join(dir, "src/c/c1.ts"), 'import { a2 } from "../a/a2.ts";\nexport const c1 = () => a2();\n');
      writeFileSync(join(dir, "src/a/a3.ts"), 'import { c1 } from "../c/c1.ts";\nexport const a3 = () => c1();\n');
      const afterNew = analyzeBoundaries(dir);
      assert.equal(afterNew.unbaselined, 2);
      assert.ok(afterNew.findings.some((f) => !f.baselined && f.key === "cycle:src/c/c1.ts->src/a/a2.ts"));

      // Taking baseline again NEVER adds the new violation (shrink-only!)
      const msgSame = recordBoundaryBaseline(dir, analyzeBoundaries(dir, { raw: true }), { session: "sess-1", agent: "tester" });
      assert.match(msgSame, /unchanged/);
      assert.equal(readBoundaryBaseline(dir)?.keys.size, 2);

      // Remove c, a3, b3 and break the cycle in b2 -> baseline reports 2 gone and shrinks to 0
      rmSync(join(dir, "src/c"), { recursive: true, force: true });
      rmSync(join(dir, "src/a/a3.ts"));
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

  test("Stop check recomputes live imports so fixing a cycle passes and cross-turn cycles are caught", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/alpha/Alpha.spec.md": "# Alpha\n\nAlpha.\n\n## invariants\n",
        "src/alpha/a1.ts": "export const A = 1;\n",
        "src/beta/Beta.spec.md": "# Beta\n\nBeta.\n\n## invariants\n",
        "src/beta/b1.ts": 'import { A } from "../alpha/a1.ts";\nexport const B = () => A;\n',
      },
      true,
    );
    try {
      // Seed cache while beta -> alpha exists.
      assert.equal(analyzeBoundaries(dir).unbaselined, 0);

      // Flip the direction: remove beta -> alpha and add alpha -> beta. No cycle exists on disk!
      writeFileSync(join(dir, "src/beta/b1.ts"), "export const B = () => 2;\n");
      writeFileSync(join(dir, "src/alpha/a1.ts"), 'import { B } from "../beta/b1.ts";\nexport const A = B();\n');
      const flipped = await runHook("SubagentStop", { cwd: dir, session_id: "s-flip", agent_type: "subagent" }, dir);
      assert.equal(flipped.exit, 0, `expected clean flip to pass, got stderr: ${flipped.stderr}`);

      // Now commit alpha -> beta (with beta clean), leave a stale cache that predates alpha -> beta,
      // then add beta -> alpha in the next session: SubagentStop must still catch the cycle.
      writeFileSync(join(dir, "src/alpha/a1.ts"), "export const A = 1;\n");
      writeFileSync(join(dir, "src/beta/b1.ts"), "export const B = () => 2;\n");
      assert.equal(analyzeBoundaries(dir).unbaselined, 0); // cache now thinks neither imports the other
      writeFileSync(join(dir, "src/alpha/a1.ts"), 'import { B } from "../beta/b1.ts";\nexport const A = B();\n');
      execFileSync("git", ["add", "src/alpha/a1.ts", "src/beta/b1.ts"], { cwd: dir });
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "alpha imports beta"], { cwd: dir });
      // Next session completes the cycle in beta/b1.ts while cache is still stale.
      writeFileSync(join(dir, "src/beta/b1.ts"), 'import { A } from "../alpha/a1.ts";\nexport const B = () => A;\n');
      const caught = await runHook("SubagentStop", { cwd: dir, session_id: "s-catch", agent_type: "subagent" }, dir);
      assert.equal(caught.exit, 2, `expected stale-cache cycle to be refused, got stdout=${caught.stdout}`);
      assert.ok(caught.stderr.includes("[cycle]"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("legal downward imports inside a baselined upward cycle are allowed, while new upward imports refuse", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- core: base\n- app -> core: top\n\n## invariants\n",
        "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: core\n\n## invariants\n",
        "src/core/legacy.ts": 'import { APP } from "../app/base.ts";\nexport const LEGACY = APP;\n',
        "src/core/util.ts": "export const U = 1;\n",
        "src/app/App.spec.md": "# App\n\nApp.\nlayer: app\n\n## invariants\n",
        "src/app/base.ts": 'import { U } from "../core/util.ts";\nexport const APP = U;\n',
      },
      true,
    );
    try {
      // Baseline the pre-existing upward import (core/legacy -> app/base).
      const raw = analyzeBoundaries(dir, { raw: true });
      // Strictly downward app/base -> core/util must NOT be blamed as a cycle finding!
      assert.ok(!raw.findings.some((f) => f.fromFile === "src/app/base.ts"), `downward edge wrongly blamed: ${JSON.stringify(raw.findings)}`);
      recordBoundaryBaseline(dir, raw, { session: "s-1", agent: "tester" });
      assert.equal(analyzeBoundaries(dir).unbaselined, 0);

      // Adding a new legal downward file app/new.ts -> core/util.ts must pass cleanly!
      writeFileSync(join(dir, "src/app/new.ts"), 'import { U } from "../core/util.ts";\nexport const NEW = U;\n');
      assert.equal(analyzeBoundaries(dir).unbaselined, 0);
      const ok = await runHook("SubagentStop", { cwd: dir, session_id: "s-down", agent_type: "subagent" }, dir);
      assert.equal(ok.exit, 0, `legal downward import should pass, got: ${ok.stderr}`);

      // Adding a new illegal upward file core/bad.ts -> app/base.ts must still refuse!
      writeFileSync(join(dir, "src/core/bad.ts"), 'import { APP } from "../app/base.ts";\nexport const BAD = APP;\n');
      const refused = await runHook("SubagentStop", { cwd: dir, session_id: "s-up", agent_type: "subagent" }, dir);
      assert.equal(refused.exit, 2);
      assert.ok(refused.stderr.includes("[layer]"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("without a baseline, touching a file with a pre-existing HEAD cycle stays advisory while a new cyclic import refuses", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a1.ts": 'import { B1 } from "../b/b1.ts";\nexport const A1 = B1;\n',
        "src/a/a2.ts": "export const A2 = 2;\n",
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b1.ts": "export const B1 = 1;\n",
        "src/b/b2.ts": 'import { A2 } from "../a/a2.ts";\nexport const B2 = A2;\n',
      },
      true,
    );
    try {
      // Seed cache so PreToolUse can run.
      analyzeBoundaries(dir);

      // PreToolUse with WriteInput.existing skips pre-existing imports when editing a comment.
      const preComment = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-upgrade",
          tool_name: "Write",
          tool_input: {
            file_path: join(dir, "src/a/a1.ts"),
            content: '// harmless comment\nimport { B1 } from "../b/b1.ts";\nexport const A1 = B1;\n',
          },
        },
        dir,
      );
      assert.equal(preComment.exit, 0);
      assert.ok(!preComment.stdout.includes("Boundary (cycle):"), `should not warn on untouched pre-existing import: ${preComment.stdout}`);

      // Editing a comment in a1.ts stays silent at PostToolUse and advisory at SubagentStop (exit 0).
      writeFileSync(join(dir, "src/a/a1.ts"), '// harmless comment\nimport { B1 } from "../b/b1.ts";\nexport const A1 = B1;\n');
      const postComment = await runHook(
        "PostToolUse",
        {
          cwd: dir,
          session_id: "s-upgrade",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/a/a1.ts"), content: '// harmless comment\nimport { B1 } from "../b/b1.ts";\nexport const A1 = B1;\n' },
        },
        dir,
      );
      assert.equal(postComment.exit, 0);
      assert.ok(!postComment.stdout.includes("Boundary (cycle):"), `PostToolUse should not spam pre-existing HEAD imports: ${postComment.stdout}`);
      const advisory = await runHook("SubagentStop", { cwd: dir, session_id: "s-upgrade", agent_type: "subagent" }, dir);
      assert.equal(advisory.exit, 0, `unrelated comment edit must not refuse without a baseline: ${advisory.stderr}`);

      // Adding a NEW cyclic import in a1.ts still refuses (exit 2).
      writeFileSync(join(dir, "src/a/a1.ts"), 'import { B1 } from "../b/b1.ts";\nimport { B2 } from "../b/b2.ts";\nexport const A1 = B1 + B2;\n');
      const refused = await runHook("SubagentStop", { cwd: dir, session_id: "s-upgrade", agent_type: "subagent" }, dir);
      assert.equal(refused.exit, 2);
      assert.ok(refused.stderr.includes("src/b/b2.ts"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PostToolUse on a spec invalidates the boundary cache without rebuilding synchronously, and PreToolUse never builds one", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a.ts": "export const A = 1;\n",
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b.ts": "export const B = 2;\n",
      },
      true,
    );
    const cacheFile = join(dir, ".coherence", "cache", "boundaries.json");
    try {
      // Fresh checkout: PreToolUse must NOT build the cache on the hot path.
      assert.equal(existsSync(cacheFile), false);
      const preCold = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-cold",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/a/a.ts"), content: "export const A = 2;\n" },
        },
        dir,
      );
      assert.equal(preCold.exit, 0);
      assert.equal(existsSync(cacheFile), false);

      // Seed cache, then edit a spec -> PostToolUse invalidates (removes) cache rather than scanning synchronously.
      analyzeBoundaries(dir);
      assert.equal(existsSync(cacheFile), true);
      const postSpec = await runHook(
        "PostToolUse",
        {
          cwd: dir,
          session_id: "s-cold",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/a/A.spec.md"), content: "# A\n\nA updated.\n\n## invariants\n" },
        },
        dir,
      );
      assert.equal(postSpec.exit, 0);
      assert.equal(existsSync(cacheFile), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retracted baseline clears it, malformed baseline throws in readBoundaryBaseline, and computeMass stays resilient", () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a.ts": 'import { B } from "../b/b.ts";\nexport const A = B;\n',
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b.ts": 'import { A } from "../a/a.ts";\nexport const B = A;\n',
      },
      true,
    );
    try {
      const raw = analyzeBoundaries(dir, { raw: true });
      recordBoundaryBaseline(dir, raw, { session: "s-1", agent: "tester" });
      const active = readBoundaryBaseline(dir);
      assert.ok(active !== undefined && active.keys.size === 2);

      // Tampering with .coherence/boundaries-baseline.json fails SHA-256 verification.
      writeFileSync(join(dir, BASELINE_FILE), JSON.stringify({ version: 1, keys: [...active.keys, "cycle:src/x->src/y"] }));
      assert.throws(() => readBoundaryBaseline(dir), /does not match/);

      // Retracting the baseline clears it.
      retract([active.id, "--because", "reset baseline", "--session", "s-1", "--agent", "tester"], { cwd: dir, now: () => new Date() });
      assert.equal(readBoundaryBaseline(dir), undefined);

      // Recording a malformed boundaries baseline decision makes readBoundaryBaseline throw, while computeMass succeeds.
      decide(
        [
          "boundaries baseline {not-valid-json}",
          "--over",
          "none",
          "--because",
          "simulate corrupt record",
          "--session",
          "s-1",
          "--agent",
          "tester",
        ],
        { cwd: dir, now: () => new Date() },
      );
      assert.throws(() => readBoundaryBaseline(dir), /unreadable/);
      const mass = computeMass(dir);
      assert.ok(mass.total.files >= 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readMirrors populates advice.boundaries from specs and steers downward end-to-end", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- core: bottom\n- app -> core: top\n\n## invariants\n",
        "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: core\n\n## invariants\n",
        "src/core/util.ts": "export const U = 1;\n",
        "src/app/App.spec.md": "# App\n\nApp.\nlayer: app\nexposes: api.ts\n\n## invariants\n",
        "src/app/api.ts": 'import { U } from "../core/util.ts";\nexport const API = U;\n',
        "src/app/internal.ts": 'export const RETRY_HEADER = "x-coherence-retry-token";\n',
      },
      true,
    );
    try {
      const reading = await readMirrors(dir, { history: false });
      assert.ok(reading.advice !== undefined, "expected readMirrors to build advice index");
      assert.ok(reading.advice.boundaries !== undefined, "expected readMirrors to populate advice.boundaries");
      assert.deepEqual(reading.advice.boundaries.layers, { core: [], app: ["core"] });
      assert.deepEqual(reading.advice.boundaries.componentImports, { "src/app": ["src/core"] });
      const advised = adviceForProvider({
        root: dir,
        index: reading.advice,
        file: "src/core/http.ts",
        text: 'const H = "x-coherence-retry-token";\n',
      });
      assert.equal(advised.length, 1);
      assert.ok(advised[0]!.text.includes("promote `RETRY_HEADER`"), `expected promote guidance, got: ${advised[0]!.text}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SubagentStop fails closed when the baseline file is corrupt or missing, and inline decisions cannot widen it", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a.ts": 'import { B } from "../b/b.ts";\nexport const A = B;\n',
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b.ts": 'import { A } from "../a/a.ts";\nexport const B = A;\n',
      },
      true,
    );
    try {
      const raw = analyzeBoundaries(dir, { raw: true });
      recordBoundaryBaseline(dir, raw, { session: "s-fail-closed", agent: "tester" });
      const baselinePath = join(dir, BASELINE_FILE);
      const original = readFileSync(baselinePath, "utf8");

      // Corrupt baseline file: SubagentStop must fail closed (exit 2) with Boundaries: error output.
      writeFileSync(baselinePath, "{x");
      const corrupt = await runHook("SubagentStop", { cwd: dir, session_id: "s-corrupt", agent_type: "subagent" }, dir);
      assert.equal(corrupt.exit, 2, `corrupt baseline must refuse at SubagentStop: ${corrupt.stderr}`);
      assert.ok(corrupt.stderr.includes("Boundaries:"), `expected Boundaries section, got: ${corrupt.stderr}`);
      assert.ok(!corrupt.stderr.includes("retract it and take the baseline again"), `error must not instruct retracting baseline: ${corrupt.stderr}`);

      // Deleted baseline file: SubagentStop must still fail closed (exit 2).
      rmSync(baselinePath);
      const missing = await runHook("SubagentStop", { cwd: dir, session_id: "s-missing", agent_type: "subagent" }, dir);
      assert.equal(missing.exit, 2, `missing baseline must refuse at SubagentStop: ${missing.stderr}`);
      assert.ok(missing.stderr.includes("Boundaries:"), `expected Boundaries section, got: ${missing.stderr}`);
      assert.ok(!missing.stderr.includes("retract it and take the baseline again"), `error must not instruct retracting baseline: ${missing.stderr}`);

      // Restore valid baseline file, then try widening with an inline decision: must throw and refuse at SubagentStop.
      writeFileSync(baselinePath, original);
      assert.equal(readBoundaryBaseline(dir)?.keys.size, 2);
      decide(
        [
          'boundaries baseline {"version":1,"keys":["k1","k2","k3"]}',
          "--over",
          "none",
          "--because",
          "attempt inline widening",
          "--session",
          "s-widen",
          "--agent",
          "tester",
        ],
        { cwd: dir, now: () => new Date() },
      );
      assert.throws(() => readBoundaryBaseline(dir), /widened/);
      const widened = await runHook("SubagentStop", { cwd: dir, session_id: "s-widen", agent_type: "subagent" }, dir);
      assert.equal(widened.exit, 2, `widened inline baseline must refuse at SubagentStop: ${widened.stderr}`);
      assert.ok(widened.stderr.includes("widened"), `expected widening error, got: ${widened.stderr}`);
      assert.ok(!widened.stderr.includes("retract it and take the baseline again"), `error must not instruct retracting baseline: ${widened.stderr}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dynamic import() expressions are captured by boundary analysis for layers, cycles, and exposes:", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- low: bottom\n- high -> low: top\n\n## invariants\n",
      "src/low/Low.spec.md": "# Low\n\nLow.\nlayer: low\nexposes: api.ts\n\n## invariants\n",
      "src/low/api.ts": "export async function bad() { return import('../high/app.ts'); }\n",
      "src/low/secret.ts": "export const SECRET = 1;\n",
      "src/high/High.spec.md": "# High\n\nHigh.\nlayer: high\n\n## invariants\n",
      "src/high/app.ts": "export async function loadSecret() { return import('../low/secret.ts'); }\n",
    });
    try {
      const report = analyzeBoundaries(dir, { raw: true });
      const kinds = new Set(report.findings.map((f) => f.kind));
      assert.ok(kinds.has("layer"), `expected layer finding from dynamic import(), got: ${JSON.stringify(report.findings)}`);
      assert.ok(kinds.has("surface"), `expected surface finding from dynamic import(), got: ${JSON.stringify(report.findings)}`);
      assert.ok(kinds.has("cycle"), `expected cycle finding from mutual dynamic import(), got: ${JSON.stringify(report.findings)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tsconfig.json extends chains inherit paths aliases for boundary checks and invalidate on base edits", () => {
    const dir = makeTree({
      "coherence.config.json": JSON.stringify({ language: "typescript" }),
      "configs/tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@core/*": ["../src/core/*"],
            "@app/*": ["${configDir}/src/app/*"],
          },
        },
      }),
      "tsconfig.json": JSON.stringify({ extends: ["./configs/tsconfig.base.json"] }),
      "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- core: bottom\n- app -> core: top\n\n## invariants\n",
      "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: core\nexposes: api.ts\n\n## invariants\n",
      "src/core/api.ts": 'import { APP } from "@app/main.ts";\nexport const API = APP;\n',
      "src/core/secret.ts": "export const SECRET = 42;\n",
      "src/app/App.spec.md": "# App\n\nApp.\nlayer: app\n\n## invariants\n",
      "src/app/main.ts": 'import { SECRET } from "@core/secret.ts";\nexport const APP = SECRET;\n',
    });
    try {
      const report = analyzeBoundaries(dir, { raw: true });
      const kinds = new Set(report.findings.map((f) => f.kind));
      assert.ok(kinds.has("layer"), `expected layer finding via inherited @app/* alias, got: ${JSON.stringify(report.findings)}`);
      assert.ok(kinds.has("surface"), `expected surface finding via inherited @core/* alias, got: ${JSON.stringify(report.findings)}`);
      assert.ok(kinds.has("cycle"), `expected cycle finding via inherited aliases, got: ${JSON.stringify(report.findings)}`);

      // Removing the alias in the base config invalidates the cached alias table.
      writeFileSync(join(dir, "configs/tsconfig.base.json"), JSON.stringify({ compilerOptions: { paths: {} } }));
      const after = analyzeBoundaries(dir, { raw: true });
      assert.equal(after.findings.length, 0, "base tsconfig edit must invalidate cached path aliases");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SubagentStop refuses when a spec-only edit (tightening exposes:) makes an existing import illegal, without refusing prose-only edits over pre-existing cycles", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- core: bottom\n- app -> core: top\n\n## invariants\n",
        "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: core\nexposes: api.ts, helper.ts\n\n## invariants\n",
        "src/core/api.ts": "export const API = 1;\n",
        "src/core/helper.ts": "export const HELPER = 2;\n",
        "src/app/App.spec.md": "# App\n\nApp.\nlayer: app\n\n## invariants\n",
        "src/app/consumer.ts": 'import { HELPER } from "../core/helper.ts";\nexport const C = HELPER;\n',
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a.ts": 'import { B } from "../b/b.ts";\nexport const A = B;\n',
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b.ts": 'import { A } from "../a/a.ts";\nexport const B = A;\n',
      },
      true,
    );
    try {
      // Editing prose only in a component with pre-existing legacy cycles (no baseline) must NOT refuse.
      writeFileSync(join(dir, "src/a/A.spec.md"), "# A\n\nA prose edit.\n\n## invariants\n");
      const proseStop = await runHook("SubagentStop", { cwd: dir, session_id: "s-prose-only", agent_type: "subagent" }, dir);
      assert.equal(proseStop.exit, 0, `prose-only spec edit must not refuse over pre-existing cycles: ${proseStop.stderr}`);

      // Tighten exposes: in Core.spec.md without touching consumer.ts -> must refuse with the surface violation.
      writeFileSync(join(dir, "src/core/Core.spec.md"), "# Core\n\nCore.\nlayer: core\nexposes: api.ts\n\n## invariants\n");
      const stop = await runHook("SubagentStop", { cwd: dir, session_id: "s-spec-only", agent_type: "subagent" }, dir);
      assert.equal(stop.exit, 2, `spec-only exposes: regression must refuse SubagentStop: ${stop.stderr}`);
      assert.match(stop.stderr, /\[surface\] src\/app\/consumer\.ts -> src\/core\/helper\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SessionStart orient delivers boundary adoption guidance on multi-component projects without ## layers or exposes:", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a.ts": 'import { B } from "../b/b.ts";\nexport const A = B;\n',
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b.ts": 'import { A } from "../a/a.ts";\nexport const B = A;\n',
      },
      true,
    );
    try {
      const start = await runHook("SessionStart", { cwd: dir, session_id: "s-adopt-orient" }, dir);
      assert.equal(start.exit, 0, start.stderr);
      const ctx = (JSON.parse(start.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      assert.match(ctx, /Boundaries: 2 components, 1 component cycle \(2 unbaselined findings\); no ## layers or exposes: declared yet\./);
      assert.match(ctx, /`boundaries`/);
      assert.match(ctx, /`boundaries baseline`/);
      assert.match(ctx, /`## layers`/);
      assert.match(ctx, /`exposes:`/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PreToolUse nudges once per session when editing a high-fan-in hub before reading its spec or callers, and stays silent once read", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "src/hub/Hub.spec.md": "# Hub\n\nHub.\n\n## invariants\n",
        "src/hub/hub.ts": "export const HUB = 1;\n",
        "src/c1/C1.spec.md": "# C1\n\nC1.\n\n## invariants\n",
        "src/c1/c1.ts": 'import { HUB } from "../hub/hub.ts";\nexport const C1 = HUB;\n',
        "src/c2/C2.spec.md": "# C2\n\nC2.\n\n## invariants\n",
        "src/c2/c2.ts": 'import { HUB } from "../hub/hub.ts";\nexport const C2 = HUB;\n',
        "src/c3/C3.spec.md": "# C3\n\nC3.\n\n## invariants\n",
        "src/c3/c3.ts": 'import { HUB } from "../hub/hub.ts";\nexport const C3 = HUB;\n',
      },
      true,
    );
    try {
      // Seed cache via SessionStart.
      const start = await runHook("SessionStart", { cwd: dir, session_id: "s-hub-1" }, dir);
      assert.equal(start.exit, 0, start.stderr);

      // 1. First edit to src/hub/hub.ts without reading spec or callers -> nudges with spec + callers.
      const pre1 = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-hub-1",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/hub/hub.ts"), content: "export const HUB = 2;\n" },
        },
        dir,
      );
      assert.equal(pre1.exit, 0, pre1.stderr);
      const ctx1 = (JSON.parse(pre1.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      assert.match(ctx1, /Hub context \(advisory\): src\/hub\/hub\.ts is imported by 3 components \(3 external files\)/);
      assert.match(ctx1, /src\/hub\/Hub\.spec\.md/);
      assert.match(ctx1, /src\/c1\/c1\.ts/);
      pre1.commit?.();

      // 2. Second edit to the same hub in the same session -> deduplicated (no second nag).
      const pre2 = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-hub-1",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/hub/hub.ts"), content: "export const HUB = 3;\n" },
        },
        dir,
      );
      assert.equal(pre2.exit, 0, pre2.stderr);
      assert.equal(pre2.stdout.trim(), "", "same hub is never nudged twice in one session");

      // 3. Fresh session that reads the spec first -> stays silent on hub edit.
      await runHook(
        "PostToolUse",
        { cwd: dir, session_id: "s-hub-read-spec", tool_name: "Read", tool_input: { file_path: join(dir, "src/hub/Hub.spec.md") } },
        dir,
      );
      const preReadSpec = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-hub-read-spec",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/hub/hub.ts"), content: "export const HUB = 4;\n" },
        },
        dir,
      );
      assert.equal(preReadSpec.stdout.trim(), "", "reading component spec suppresses hub nudge");

      // 4. Fresh session that reads one external caller first -> stays silent on hub edit.
      await runHook(
        "PostToolUse",
        { cwd: dir, session_id: "s-hub-read-caller", tool_name: "Read", tool_input: { file_path: join(dir, "src/c2/c2.ts") } },
        dir,
      );
      const preReadCaller = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-hub-read-caller",
          tool_name: "Write",
          tool_input: { file_path: join(dir, "src/hub/hub.ts"), content: "export const HUB = 5;\n" },
        },
        dir,
      );
      assert.equal(preReadCaller.stdout.trim(), "", "reading an external caller suppresses hub nudge");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clean exposed/bottom-layer hub stays silent on additive edits and nudges only on breaking export removals or renames", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- foundation: bottom\n- app -> foundation: top\n\n## invariants\n",
        "src/core/Core.spec.md": "# Core\n\nCore.\nlayer: foundation\nexposes: index.ts, api.ts\n\n## invariants\n",
        "src/core/impl.ts": "export const KEEP = 1;\nexport const DROP = 2;\n",
        "src/core/index.ts": 'export { KEEP, DROP } from "./impl.ts";\n',
        "src/core/api.ts": "export function stableFn() { return 1; }\nexport const VALUE = 2;\n",
        "src/c1/C1.spec.md": "# C1\n\nC1.\nlayer: app\n\n## invariants\n",
        "src/c1/c1.ts": 'import { KEEP } from "../core/index.ts";\nimport { stableFn } from "../core/api.ts";\nexport const C1 = KEEP + stableFn();\n',
        "src/c2/C2.spec.md": "# C2\n\nC2.\nlayer: app\n\n## invariants\n",
        "src/c2/c2.ts": 'import { KEEP } from "../core/index.ts";\nimport { stableFn } from "../core/api.ts";\nexport const C2 = KEEP + stableFn();\n',
        "src/c3/C3.spec.md": "# C3\n\nC3.\nlayer: app\n\n## invariants\n",
        "src/c3/c3.ts": 'import { KEEP } from "../core/index.ts";\nimport { stableFn } from "../core/api.ts";\nexport const C3 = KEEP + stableFn();\n',
      },
      true,
    );
    try {
      const start = await runHook("SessionStart", { cwd: dir, session_id: "s-clean-hub" }, dir);
      assert.equal(start.exit, 0, start.stderr);

      // 1. Additive Edit on exposed bottom-layer module src/core/api.ts -> silent (no alert fatigue).
      const additive = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-clean-hub",
          tool_name: "Edit",
          tool_input: {
            file_path: join(dir, "src/core/api.ts"),
            old_string: "export const VALUE = 2;",
            new_string: "export const VALUE = 2;\nexport const EXTRA = 3;",
          },
        },
        dir,
      );
      assert.equal(additive.stdout.trim(), "", "additive edit to clean exposed facade must stay silent");

      // 2. Breaking Edit renaming an exported function on src/core/api.ts -> nudges with breaking-export message.
      const breakingMod = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-clean-hub",
          tool_name: "Edit",
          tool_input: {
            file_path: join(dir, "src/core/api.ts"),
            old_string: "export function stableFn() { return 1; }",
            new_string: "export function renamedFn() { return 1; }",
          },
        },
        dir,
      );
      const ctxMod = (JSON.parse(breakingMod.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      assert.match(ctxMod, /Hub context \(advisory\): src\/core\/api\.ts removes or renames an exported symbol and is imported by 3 components/);

      // 3. Breaking Edit dropping a re-exported symbol on pure barrel src/core/index.ts -> nudges.
      const breakingBarrel = await runHook(
        "PreToolUse",
        {
          cwd: dir,
          session_id: "s-clean-hub",
          tool_name: "Edit",
          tool_input: {
            file_path: join(dir, "src/core/index.ts"),
            old_string: 'export { KEEP, DROP } from "./impl.ts";',
            new_string: 'export { KEEP } from "./impl.ts";',
          },
        },
        dir,
      );
      const ctxBarrel = (JSON.parse(breakingBarrel.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      assert.match(ctxBarrel, /Hub context \(advisory\): src\/core\/index\.ts removes or renames an exported symbol and is imported by 3 components/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computeBoundaryDelta and boundaries --base report exact cycle deltas and only non-composer fan-out increases", () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript" }),
        "Root.spec.md": "# Root\n\nRoot.\n\n## layers\n- low: bottom\n- mid -> low: middle\n- top -> mid, low: composers\n\n## invariants\n",
        "src/l1/L1.spec.md": "# L1\n\nL1.\nlayer: low\n\n## invariants\n",
        "src/l1/l1.ts": "export const L1 = 1;\n",
        "src/l2/L2.spec.md": "# L2\n\nL2.\nlayer: low\n\n## invariants\n",
        "src/l2/l2.ts": "export const L2 = 2;\n",
        "src/l3/L3.spec.md": "# L3\n\nL3.\nlayer: low\n\n## invariants\n",
        "src/l3/l3.ts": "export const L3 = 3;\n",
        "src/mid/Mid.spec.md": "# Mid\n\nMid.\nlayer: mid\n\n## invariants\n",
        "src/mid/work.ts": 'import { L1 } from "../l1/l1.ts";\nimport { L2 } from "../l2/l2.ts";\nexport const W = L1 + L2;\n',
        "src/top/Top.spec.md": "# Top\n\nTop.\nlayer: top\n\n## invariants\n",
        "src/top/composer.ts": 'import { L1 } from "../l1/l1.ts";\nimport { L2 } from "../l2/l2.ts";\nexport const C = L1 + L2;\n',
      },
      true,
    );
    try {
      // 1. Increasing fan-out on top-layer composer only -> stays silent (composers are expected to fan out).
      writeFileSync(
        join(dir, "src/top/composer.ts"),
        'import { L1 } from "../l1/l1.ts";\nimport { L2 } from "../l2/l2.ts";\nimport { L3 } from "../l3/l3.ts";\nexport const C = L1 + L2 + L3;\n',
      );
      const outComposer: string[] = [];
      const errComposer: string[] = [];
      assert.equal(boundariesCommand(["--base", "HEAD"], { cwd: dir, out: (s) => outComposer.push(s), err: (s) => errComposer.push(s) }), 0, errComposer.join("\n"));
      assert.doesNotMatch(outComposer.join("\n"), /fan-out increase/, "top-layer composer must not emit fan-out increase noise");

      // 2. Increasing fan-out on mid-layer worker from 2 -> 3 -> emits exact before -> after (+1).
      writeFileSync(
        join(dir, "src/mid/work.ts"),
        'import { L1 } from "../l1/l1.ts";\nimport { L2 } from "../l2/l2.ts";\nimport { L3 } from "../l3/l3.ts";\nexport const W = L1 + L2 + L3;\n',
      );
      const outMid: string[] = [];
      const errMid: string[] = [];
      assert.equal(boundariesCommand(["--base", "HEAD"], { cwd: dir, out: (s) => outMid.push(s), err: (s) => errMid.push(s) }), 0, errMid.join("\n"));
      assert.match(outMid.join("\n"), /delta vs [0-9a-f]{7}: .*fan-out increase: src\/mid\/work\.ts \(2 -> 3 components, \+1\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computeBoundaryDelta ignores config-ignored files at base revision and apply_patch parses multi-hunk updates and deletions", async () => {
    const dir = makeTree(
      {
        "coherence.config.json": JSON.stringify({ language: "typescript", ignore: ["promo"] }),
        "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
        "src/a/a.ts": "export const A = 1;\n",
        "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
        "src/b/b.ts": "export const B = 2;\n",
        // Ignored folder importing both components — must be excluded from BOTH head and base readings!
        "promo/demo.ts": 'import { A } from "../src/a/a.ts";\nimport { B } from "../src/b/b.ts";\nexport const D = A + B;\n',
      },
      true,
    );
    try {
      writeFileSync(join(dir, "promo/demo.ts"), "export const D = 0;\n");
      const delta = computeBoundaryDelta(dir, "HEAD", ["promo/demo.ts"]);
      assert.ok(delta !== undefined);
      assert.deepEqual(delta.findings, { before: 0, after: 0 });
      assert.deepEqual(delta.cycles, { before: 0, after: 0 });
      assert.deepEqual(delta.gravityWells, { before: 0, after: 0 });
      assert.equal(delta.maxFanOutIncrease, undefined);

      // Multi-hunk apply_patch + *** Delete File:
      const { applyWrittenEdit, writtenEditSpecs } = await import("../core/pure.ts");
      const patch = [
        "*** Begin Patch",
        "*** Update File: src/a/a.ts",
        "@@",
        " export const A = 1;",
        "-export const OLD1 = 10;",
        "+export const NEW1 = 10;",
        "@@",
        " export const MID = 2;",
        "-export const OLD2 = 20;",
        "+export const NEW2 = 20;",
        "*** Delete File: src/b/b.ts",
        "*** End Patch",
      ].join("\n");
      const specs = writtenEditSpecs({ tool_name: "apply_patch", tool_input: { patch } });
      assert.equal(specs.length, 2);
      const existing = "export const A = 1;\nexport const OLD1 = 10;\nexport const MID = 2;\nexport const OLD2 = 20;\n";
      const projected = applyWrittenEdit(existing, specs[0]!);
      assert.equal(projected, "export const A = 1;\nexport const NEW1 = 10;\nexport const MID = 2;\nexport const NEW2 = 20;\n");
      assert.equal(specs[1]!.name, "src/b/b.ts");
      assert.equal(specs[1]!.fullText, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
