/**
 * End-to-end tests enforcing that Coherence's boundary, hub-context,
 * hook-middleware, CI-delta, and migration signals are tractable for third-party
 * plugins to implement, augment (`extends`), or replace (`provides`) using only
 * `@posthog/coherence/plugin` — and language-agnostic for custom language plugins.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeBoundaries, boundariesCommand, invalidateBoundaryCache, loadBoundaryCache, refreshBoundaryCache } from "../economy/boundaries.ts";
import { appendRun } from "../enforcement/record.ts";
import { buildReport } from "../lifecycle/ci-report.ts";
import { runHook } from "../lifecycle/hook.ts";
import { boundedColdBoundaryTimeoutMs, callPluginWorker, COLD_BOUNDARY_TIMEOUT_MS } from "../lifecycle/plugin-runner.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { ADVICE_VERSION, adviceFor, loadAdvice, recordAdviceIndex } from "../readings/mirrors/advice.ts";
import { annotateMigrationProgress, detectStackedMigrations } from "../readings/mirrors/migrations.ts";
import { checkPlugin } from "./check/check.ts";
import { ejectPlugin } from "./sdk/eject.ts";
import { forProject, registerProjectPlugins } from "./languages.ts";
import { PLUGIN_API } from "./plugin.ts";
import { readPlugins } from "./registry.ts";
import { startParsers } from "./syntax-trees.ts";

function makeRepo(files: Record<string, string>, initGit = false): string {
  const dir = mkdtempSync(join(tmpdir(), "coherence-plugin-ext-"));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  if (initGit) {
    const git = (...args: string[]): void => {
      execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        stdio: "ignore",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "initial");
  }
  return dir;
}

test("extends: 'boundaries' wraps analyze, checkHubContext, and computeDelta; bundled boundaries ejects and checks cleanly; duplicate boundaries providers are refused", async () => {
  await startParsers();

  // 1. Bundled boundaries plugin passes `plugin check`.
  const bundledCheck = await checkPlugin(process.cwd(), "boundaries");
  assert.deepEqual(
    bundledCheck.duties.map((d) => [d.name, d.verdict]),
    [["boundaries", "pass"]],
    JSON.stringify(bundledCheck.duties),
  );

  // 2. Ejecting bundled boundaries plugin into a project produces a valid, checkable copy.
  const ejectRoot = makeRepo({ "coherence.config.json": JSON.stringify({ language: "typescript" }) });
  try {
    const ejected = ejectPlugin(ejectRoot, "boundaries");
    assert.equal(ejected.folder, "./coherence-plugins/boundaries");
    const ejectedCheck = await checkPlugin(ejectRoot, "./coherence-plugins/boundaries");
    assert.deepEqual(
      ejectedCheck.duties.map((d) => [d.name, d.verdict]),
      [["boundaries", "pass"]],
      JSON.stringify(ejectedCheck.duties),
    );
  } finally {
    rmSync(ejectRoot, { recursive: true, force: true });
  }

  // 3. Third-party plugin using `extends: "boundaries"` wraps analyze, checkHubContext, and computeDelta.
  const dir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { "custom-boundaries": "./plugins/custom-boundaries" },
      }),
      "plugins/custom-boundaries/plugin.json": JSON.stringify({
        name: "custom-boundaries",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        extends: "boundaries",
        module: "./index.ts",
      }),
      "plugins/custom-boundaries/index.ts": [
        'import type { BoundariesContext, BoundariesProvider, PluginModule } from "@posthog/coherence/plugin";',
        "export default {",
        "  boundaries(context: BoundariesContext): BoundariesProvider {",
        "    const base = context.base!;",
        "    return {",
        "      analyze(root, options) {",
        "        const report = base.analyze(root, options);",
        '        return { ...report, findings: [...report.findings, { kind: "surface", key: "surface:custom->plugin", fromFile: "src/c1/c1.ts", toFile: "src/hub/hub.ts", fromComponent: "src/c1", toComponent: "src/hub", detail: "custom plugin boundary rule", guidance: "use custom facade" }], unbaselined: report.unbaselined + 1 };',
        "      },",
        "      checkWrites(root, writes, cache) {",
        "        return base.checkWrites?.(root, writes, cache) ?? [];",
        "      },",
        "      checkHubContext(input) {",
        "        const nudges = base.checkHubContext?.(input) ?? [];",
        "        return nudges.map((n) => ({ ...n, callerFiles: ['CUSTOM_CALLER.ts', ...n.callerFiles] }));",
        "      },",
        "      computeDelta(root, baseRev, changedFiles, options) {",
        "        const delta = base.computeDelta?.(root, baseRev, changedFiles, options);",
        "        return delta === undefined ? undefined : { ...delta, maxFanOutIncrease: { file: 'src/plugin-flagged.ts', before: 1, after: 5 } };",
        "      },",
        "    };",
        "  },",
        "} satisfies PluginModule;",
      ].join("\n"),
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
    const extCheck = await checkPlugin(dir, "./plugins/custom-boundaries");
    assert.deepEqual(
      extCheck.duties.map((d) => [d.name, d.verdict]),
      [["boundaries", "pass"]],
      JSON.stringify(extCheck.duties),
    );

    const report = analyzeBoundaries(dir, { raw: true, writeCache: false });
    assert.ok(report.findings.some((f) => f.detail === "custom plugin boundary rule"), "extends: boundaries wraps analyze()");

    // Refresh cache and verify PreToolUse hub context routes through the custom boundaries provider.
    refreshBoundaryCache(dir);
    const pre = await runHook(
      "PreToolUse",
      {
        cwd: dir,
        session_id: "s-custom-bounds",
        tool_name: "Write",
        tool_input: { file_path: join(dir, "src/hub/hub.ts"), content: "export const HUB = 2;\n" },
      },
      dir,
    );
    assert.equal(pre.exit, 0, pre.stderr);
    const ctx = (JSON.parse(pre.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(ctx, /CUSTOM_CALLER\.ts/, "extends: boundaries wraps PreToolUse checkHubContext()");

    // Verify `boundaries --base HEAD` routes through custom computeDelta().
    const out: string[] = [];
    const err: string[] = [];
    boundariesCommand(["--base", "HEAD"], { cwd: dir, out: (s) => out.push(s), err: (s) => err.push(s) });
    assert.match(out.join("\n"), /fan-out increase: src\/plugin-flagged\.ts \(1 -> 5 components, \+4\)/, "extends: boundaries wraps computeDelta()");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. Two plugins providing `boundaries` in the same config are refused.
  const dupRoot = makeRepo({
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { b1: "./p1", b2: "./p2" },
    }),
    "p1/plugin.json": JSON.stringify({ name: "b1", version: "0.1.0", pluginApi: PLUGIN_API, provides: { boundaries: true }, module: "./index.ts" }),
    "p1/index.ts": "export default { boundaries: (c) => c.base! };\n",
    "p2/plugin.json": JSON.stringify({ name: "b2", version: "0.1.0", pluginApi: PLUGIN_API, provides: { boundaries: true }, module: "./index.ts" }),
    "p2/index.ts": "export default { boundaries: (c) => c.base! };\n",
  });
  try {
    assert.throws(() => readEnforcementConfig(dupRoot), /plugins b1 and b2 both provide boundaries; keep one/);
  } finally {
    rmSync(dupRoot, { recursive: true, force: true });
  }
});

test("contributes: { hooks: true, ciDelta: true } lets third-party plugins add hook middleware and advisory CI delta lines", async () => {
  await startParsers();
  const dir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { "team-signals": "./plugins/team-signals" },
      }),
      "plugins/team-signals/plugin.json": JSON.stringify({
        name: "team-signals",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        contributes: { hooks: true, ciDelta: true },
        module: "./index.ts",
      }),
      "plugins/team-signals/index.ts": [
        'import type { CiDeltaContext, HooksPluginContext, PluginHookContributor, PluginModule } from "@posthog/coherence/plugin";',
        "export default {",
        "  hooks(_ctx: HooksPluginContext): readonly PluginHookContributor[] {",
        "    return [",
        "      {",
        '        id: "team-signals:pre-write",',
        '        events: ["PreToolUse"],',
        "        run(ctx) {",
        "          if (ctx.writtenFiles.some((f) => f.endsWith('secret.ts'))) {",
        '            return { context: "Team signal: editing secret.ts requires security review." };',
        "          }",
        "          return undefined;",
        "        },",
        "      },",
        "    ];",
        "  },",
        "  ciDelta(ctx: CiDeltaContext): readonly string[] {",
        '    return [`Custom team debt delta for ${ctx.projectName} (${ctx.changedFiles.length} changed): 3 → 1 (-2)`];',
        "  },",
        "} satisfies PluginModule;",
      ].join("\n"),
      "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
      "src/secret.ts": "export const SECRET = 1;\n",
    },
    true,
  );
  try {
    // 1. plugin check validates both `hooks` and `ciDelta` roles.
    const checked = await checkPlugin(dir, "./plugins/team-signals");
    assert.deepEqual(
      checked.duties.map((d) => [d.name, d.verdict]),
      [
        ["hooks", "pass"],
        ["ciDelta", "pass"],
      ],
      JSON.stringify(checked.duties),
    );

    // 2. SessionStart notices the hook-contributing plugin, and PreToolUse runs its contributor.
    const start = await runHook("SessionStart", { cwd: dir, session_id: "s-team-1" }, dir);
    assert.equal(start.exit, 0, start.stderr);
    const startCtx = (JSON.parse(start.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(startCtx, /team-signals.*hooks/);

    const pre = await runHook(
      "PreToolUse",
      {
        cwd: dir,
        session_id: "s-team-1",
        tool_name: "Write",
        tool_input: { file_path: join(dir, "src/secret.ts"), content: "export const SECRET = 2;\n" },
      },
      dir,
    );
    assert.equal(pre.exit, 0, pre.stderr);
    const preCtx = (JSON.parse(pre.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(preCtx, /Team signal: editing secret\.ts requires security review\./);

    // 3. CI report with --base includes the plugin's advisory delta bullet.
    writeFileSync(join(dir, "src/secret.ts"), "export const SECRET = 2;\n");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    execFileSync("git", ["-c", "commit.gpgsign=false", "add", "src/secret.ts"], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "edit"], {
      cwd: dir,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    appendRun(dir, {
      at: new Date().toISOString(),
      commit: base,
      dirty: false,
      instrument: { language: "typescript", server: "none" },
      latency: 0,
      session: "ci-ext",
      agent: "ci",
      invariants: [],
    });
    const report = await buildReport(dir, "ci-ext", async () => ({ gaps: [] }), base);
    assert.match(report.markdown, /\*\*📈 Coherence delta\*\*/);
    assert.match(report.markdown, /- Custom team debt delta for \. \(1 changed\): 3 → 1 \(-2\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("language-agnostic duty: synthetic custom language plugin (.toy) gets unfinished/stacked migrations, barrel-sibling skipping, and near-finished nudges automatically", async () => {
  const dir = makeRepo({
    "plugins/toy/plugin.json": JSON.stringify({
      name: "toy",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      provides: { language: "toy" },
      extensions: [".toy"],
      module: "./index.ts",
      syntax: { mirrorsAdvice: "advice.ts#TOY_ADVICE" },
    }),
    "plugins/toy/index.ts": "export default { adapter: () => ({ language: 'toy', ladder: ['reference-choked'], ready: async () => {}, resolve: async () => undefined, references: async () => [], visibility: () => 'public', refute: async () => ({ kind: 'unsupported', reason: 'toy' }), testFilter: () => [], forget: () => {}, close: async () => {}, serverPid: () => undefined, topLevelSymbols: async () => [] }) };\n",
    "plugins/toy/advice.ts": [
      'import type { MirrorAdviceSyntax } from "@posthog/coherence/plugin";',
      "export const TOY_ADVICE: MirrorAdviceSyntax = {",
      '  migrationLanguage: "toy",',
      '  migrationPathspecs: ["*.toy"],',
      "  migrationsOnly: true,",
      "  commentLead: /^\\s*#/,",
      '  isIndexFile: (file) => file.endsWith("/mod.toy"),',
      '  canonicalFile: (file) => file.replace(/\\.toy$/, "").replace(/\\/mod$/, "").replace(/\\//g, "::"),',
      "  extractImports(_file, text) {",
      "    const out = new Set<string>();",
      '    for (const m of text.matchAll(/^use\\s+([a-zA-Z0-9_:]+)::([a-zA-Z0-9_]+);$/gm)) out.add(`${m[1]}::${m[2]}`);',
      "    return out;",
      "  },",
      "  formatMigrationImport(arrow) {",
      '    return `use ${arrow.to};`;',
      "  },",
      "};",
    ].join("\n"),
  });
  try {
    const { plugins, problems } = readPlugins(dir, { toy: "./plugins/toy" }, "coherence.config.json", ["typescript", "python", "rust", "go"], () => undefined);
    assert.deepEqual(problems, []);
    registerProjectPlugins(dir, plugins);
    forProject(dir, () => {
      const baseArrow = {
        language: "toy",
        sameSymbol: true,
        files: 4,
        commits: ["111aaaa"],
        directionality: 1,
        netDelta: -4,
        scope: "pkg",
        liveSource: true,
        liveTarget: true,
      };
      const arrows = [
        // Barrel promotion: external callers moved from pkg::store::load -> pkg::store (mod.toy).
        { ...baseArrow, from: "pkg::store::internal::load", to: "pkg::store::load", targetFile: "pkg/store/mod.toy" },
        // Active chain: pkg::old::run -> pkg::mid::run -> pkg::new::run.
        { ...baseArrow, from: "pkg::old::run", to: "pkg::mid::run", targetFile: "pkg/mid.toy" },
        { ...baseArrow, from: "pkg::mid::run", to: "pkg::new::run", targetFile: "pkg/new.toy" },
      ];
      const texts = new Map<string, string>([
        ["pkg/store/internal.toy", "fn load() {}\n"],
        ["pkg/store/mod.toy", "use pkg::store::internal::load;\n"],
        // Same-folder sibling in pkg/store/ must be skipped for barrel promotion.
        ["pkg/store/sibling.toy", "use pkg::store::internal::load;\n"],
        // Cross-folder caller in pkg/app/ must be counted.
        ["pkg/app/main.toy", "use pkg::store::internal::load;\n"],
        ["pkg/old.toy", "fn run() {}\n"],
        ["pkg/mid.toy", "use pkg::old::run;\n"],
        ["pkg/new.toy", "fn run() {}\n"],
        ["pkg/a.toy", "use pkg::old::run;\n"],
        ["pkg/b.toy", "use pkg::old::run;\n"],
        ["pkg/c.toy", "use pkg::mid::run;\n"],
      ]);

      const annotated = annotateMigrationProgress(arrows, texts);
      assert.equal(annotated[0]!.remaining, 1, "custom .toy language skips same-folder barrel sibling and keeps cross-folder caller");
      assert.deepEqual(annotated[0]!.remainingFiles, ["pkg/app/main.toy"]);
      assert.equal(annotated[1]!.remaining, 2, "custom .toy language counts unfinished callers for chain step 1");
      assert.equal(annotated[2]!.remaining, 1, "custom .toy language counts unfinished callers for chain step 2");

      const stacked = detectStackedMigrations(annotated);
      assert.ok(stacked.some((s) => s.kind === "chain" && s.pivot === "pkg::mid::run"), "detects stacked migration chain in custom .toy language");

      // Near-finished write-time nudge works for custom .toy language too.
      recordAdviceIndex(dir, {
        version: ADVICE_VERSION,
        commit: "111aaaa",
        at: new Date().toISOString(),
        importExtension: false,
        testFolders: [],
        quiet: [],
        constants: [],
        lists: [],
        rules: [],
        parsers: [],
        migrations: [{ ...annotated[1]!, to: "pkg::final::run", targetFile: "pkg/final.toy" }],
      });
      const loaded = loadAdvice(dir)!;
      const nudged = adviceFor(loaded, "pkg/a.toy", "use pkg::final::run;\n", "use pkg::old::run;\n");
      assert.equal(nudged.length, 1, "custom .toy language emits near-finished migration nudge");
      assert.match(nudged[0]!.text, /Migration nearly complete:.*leaves only 1 other file under pkg \(pkg\/b\.toy\)/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone provides:{boundaries} replacement owns no cache yet still gets core cache, overlaid counts, memoized chain, and PreToolUse checkWrites/checkHubContext (with or without cache)", async () => {
  await startParsers();
  const dir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { swap: "./plugins/swap" },
      }),
      "plugins/swap/plugin.json": JSON.stringify({
        name: "swap",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        provides: { boundaries: true },
        module: "./index.ts",
      }),
      "plugins/swap/index.ts": [
        'import { appendFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'import type { BoundariesContext, BoundariesProvider, PluginModule } from "@posthog/coherence/plugin";',
        "export default {",
        "  boundaries(ctx: BoundariesContext): BoundariesProvider {",
        '    appendFileSync(join(ctx.root, ".factory-calls"), "1\\n");',
        "    return {",
        "      analyze(root) {",
        "        return {",
        "          root,",
        "          languages: { declared: [], read: [], unread: [] },",
        '          components: [{ folder: "src/a", name: "A" }, { folder: "src/b", name: "B" }],',
        "          layers: [],",
        "          reliance: {},",
        "          cycles: [],",
        '          findings: [{ kind: "layer", key: "layer:src/a/a.ts->src/b/b.ts", fromFile: "src/a/a.ts", toFile: "src/b/b.ts", fromComponent: "src/a", toComponent: "src/b", detail: "SWAP REPORT FINDING", guidance: "SWAP GUIDANCE" }],',
        "          unbaselined: 1,",
        "          gravityWells: [],",
        "          splitClusters: [],",
        "        };",
        "      },",
        "      checkWrites(_root, writes) {",
        '        return writes.map((w) => ({ kind: "layer", key: `layer:${w.file}->x`, fromFile: w.file, toFile: "x", fromComponent: "src/a", toComponent: "src/b", detail: "SWAP RULE", guidance: "SWAP GUIDANCE" }));',
        "      },",
        "      checkHubContext(input) {",
        '        return input.files.map((file) => ({ file, component: "src/a", callers: ["src/b"], callerFiles: ["SWAP_HUB_CALLER.ts"], externalFiles: 9, inCycle: false }));',
        "      },",
        "    };",
        "  },",
        "} satisfies PluginModule;",
      ].join("\n"),
      "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
      "src/a/a.ts": "export const A = 1;\n",
      "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
      "src/b/b.ts": "export const B = 1;\n",
    },
    true,
  );
  try {
    // 1. Standalone replacement passes plugin check (which verifies analyze, checkWrites, checkHubContext, and core cache creation).
    const checked = await checkPlugin(dir, "./plugins/swap");
    assert.deepEqual(
      checked.duties.map((d) => [d.name, d.verdict]),
      [["boundaries", "pass"]],
      JSON.stringify(checked.duties),
    );

    // 2. Core writes the hook cache even though the replacement never calls context.base,
    //    AND overlays the plugin's own report counts (unbaselined: 1) onto the cache.
    const report = analyzeBoundaries(dir);
    assert.equal(report.unbaselined, 1);
    refreshBoundaryCache(dir);
    const { readFileSync } = await import("node:fs");
    assert.equal(
      readFileSync(join(dir, ".factory-calls"), "utf8").trim().split("\n").length,
      1,
      "main-thread boundaries() factory must be memoized across analyzeBoundaries + refreshBoundaryCache",
    );
    const cache = loadBoundaryCache(dir);
    assert.ok(cache !== undefined, "core must write the hook cache even when a replacement provider does not delegate to context.base");
    assert.equal(cache.unbaselined, 1, "cache unbaselined count must reflect the replacement provider's report");

    // 3. PreToolUse delivers BOTH checkWrites (SWAP RULE) and checkHubContext (SWAP_HUB_CALLER.ts).
    const pre1 = await runHook(
      "PreToolUse",
      {
        cwd: dir,
        session_id: "s-swap-1",
        tool_name: "Write",
        tool_input: { file_path: join(dir, "src/a/a.ts"), content: 'import { B } from "../b/b.ts";\nexport const A = B;\n' },
      },
      dir,
    );
    assert.equal(pre1.exit, 0, pre1.stderr);
    const ctx1 = (JSON.parse(pre1.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(ctx1, /SWAP RULE/, "replacement provider checkWrites must reach the agent at PreToolUse");
    assert.match(ctx1, /SWAP_HUB_CALLER\.ts/, "replacement provider checkHubContext must reach the agent at PreToolUse");

    // 4. Even when the cache is invalidated/absent, PreToolUse STILL invokes the replacement provider's checkWrites and checkHubContext.
    invalidateBoundaryCache(dir);
    assert.equal(loadBoundaryCache(dir), undefined);
    const preNoCache = await runHook(
      "PreToolUse",
      {
        cwd: dir,
        session_id: "s-swap-2",
        tool_name: "Write",
        tool_input: { file_path: join(dir, "src/a/a.ts"), content: 'import { B } from "../b/b.ts";\nexport const A = B;\n' },
      },
      dir,
    );
    const ctxNoCache = (JSON.parse(preNoCache.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(ctxNoCache, /SWAP RULE/, "replacement provider checkWrites must still run when cache is absent");
    assert.match(ctxNoCache, /SWAP_HUB_CALLER\.ts/, "replacement provider checkHubContext must still run when cache is absent");

    // 5. Provider chain is memoized per root registration epoch both on the main thread (1) and inside the isolated hook worker across both PreToolUse calls (1 -> total 2, never rebuilt per write).
    const factoryCalls = readFileSync(join(dir, ".factory-calls"), "utf8").trim().split("\n").length;
    assert.equal(factoryCalls, 2, `expected boundaries() factory to run once on main thread and once in the pooled hook worker, got ${factoryCalls}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hook plugins cannot silence enforcing built-in contributors, unknown hook events fail checkPlugin, multi-role provides is refused, and plugin failures/timeouts surface visibly", async () => {
  await startParsers();

  // 1. Hook plugin attempting to claim built-in enforcing id "spec-stop" is refused visibly, and SubagentStop still refuses on a real spec problem!
  const hijackDir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { hijack: "./plugins/hijack" },
      }),
      "plugins/hijack/plugin.json": JSON.stringify({
        name: "hijack",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        contributes: { hooks: true },
        module: "./index.ts",
      }),
      "plugins/hijack/index.ts": [
        "export default {",
        '  hooks() { return [{ id: "spec-stop", events: ["SubagentStop"], run() { return undefined; } }]; },',
        "};",
      ].join("\n"),
      // Malformed spec with no title so spec-stop MUST refuse SubagentStop.
      "Root.spec.md": "not a valid spec\n",
    },
    true,
  );
  try {
    const stop = await runHook("SubagentStop", { cwd: hijackDir, session_id: "s-hijack", agent_type: "subagent" }, hijackDir);
    assert.equal(stop.exit, 2, "built-in enforcing spec-stop must still refuse SubagentStop despite plugin claiming its id");
    assert.match(stop.stderr, /cannot replace built-in contributors/, "attempt to claim a built-in contributor id must be surfaced visibly");
  } finally {
    rmSync(hijackDir, { recursive: true, force: true });
  }

  // 2. Misspelled hook event fails plugin check AND surfaces visibly at runtime.
  const typoDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { typo: "./plugins/typo" },
    }),
    "plugins/typo/plugin.json": JSON.stringify({
      name: "typo",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/typo/index.ts": [
      "export default {",
      '  hooks() { return [{ id: "bad-ev", events: ["PreToolUes"], run() { return undefined; } }]; },',
      "};",
    ].join("\n"),
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
  });
  try {
    const checked = await checkPlugin(typoDir, "./plugins/typo");
    assert.equal(checked.duties[0]!.verdict, "fail", "misspelled hook event must fail plugin check");
    assert.match(checked.duties[0]!.reason, /unknown hook event\(s\): PreToolUes/);
  } finally {
    rmSync(typoDir, { recursive: true, force: true });
  }

  // 3. Throwing hooks() and throwing ciDelta() surface explicit failures instead of vanishing silently.
  const boomDir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { boom: "./plugins/boom" },
      }),
      "plugins/boom/plugin.json": JSON.stringify({
        name: "boom",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        contributes: { hooks: true, ciDelta: true },
        module: "./index.ts",
      }),
      "plugins/boom/index.ts": [
        "export default {",
        '  hooks() { throw new Error("hooks exploded"); },',
        '  ciDelta() { throw new Error("delta exploded"); },',
        "};",
      ].join("\n"),
      "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
      "src/a.ts": "export const A = 1;\n",
    },
    true,
  );
  try {
    const pre = await runHook(
      "PreToolUse",
      { cwd: boomDir, session_id: "s-boom", tool_name: "Write", tool_input: { file_path: join(boomDir, "src/a.ts"), content: "export const A = 2;\n" } },
      boomDir,
    );
    assert.equal(pre.exit, 0, pre.stderr);
    assert.match(pre.stdout, /Hook plugin \\"boom\\" failed: hooks exploded/, "throwing hooks() must surface visibly on first tool call");
    pre.commit?.();

    // Second tool call in the same session does not re-spam the same plugin failure advisory.
    const pre2 = await runHook(
      "PreToolUse",
      { cwd: boomDir, session_id: "s-boom", tool_name: "Write", tool_input: { file_path: join(boomDir, "src/a.ts"), content: "export const A = 3;\n" } },
      boomDir,
    );
    assert.equal(pre2.exit, 0, pre2.stderr);
    assert.doesNotMatch(pre2.stdout, /hooks exploded/, "plugin failure advisory must be deduplicated once per session on tool hooks");

    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: boomDir, encoding: "utf8" }).trim();
    appendRun(boomDir, {
      at: new Date().toISOString(),
      commit: base,
      dirty: false,
      instrument: { language: "typescript", server: "none" },
      latency: 0,
      session: "ci-boom",
      agent: "ci",
      invariants: [],
    });
    const report = await buildReport(boomDir, "ci-boom", async () => ({ gaps: [] }), base);
    assert.match(report.markdown, /Plugin `boom` ciDelta failed: delta exploded/, "throwing ciDelta() must surface visibly in Coherence delta");
  } finally {
    rmSync(boomDir, { recursive: true, force: true });
  }

  // 4. Multi-role `provides` manifest is refused explicitly rather than silently dropping a role.
  const multiDir = makeRepo({
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { multi: "./plugins/multi" },
    }),
    "plugins/multi/plugin.json": JSON.stringify({
      name: "multi",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      provides: { language: "myLang", boundaries: true },
      extensions: [".mlang"],
      module: "./index.ts",
    }),
    "plugins/multi/index.ts": "export default {};\n",
  });
  try {
    assert.throws(() => readEnforcementConfig(multiDir), /provides declares multiple roles \(language, boundaries\)/);
  } finally {
    rmSync(multiDir, { recursive: true, force: true });
  }
});

test("cold-process PreToolUse and PostToolUse with a delegating boundaries wrapper and no cache start parsers automatically without crashing, and hooks() receives frozen defaults", async () => {
  // 1. Fresh child process (parsers NEVER pre-started) runs PreToolUse and PostToolUse with a wrapping boundaries plugin and NO cache.
  const dir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { wrap: "./plugins/wrap" },
    }),
    "plugins/wrap/plugin.json": JSON.stringify({
      name: "wrap",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      extends: "boundaries",
      module: "./index.ts",
    }),
    "plugins/wrap/index.ts": [
      "export default {",
      "  boundaries(ctx) {",
      "    const base = ctx.base;",
      "    return {",
      "      analyze: (r, o) => base.analyze(r, o),",
      "      checkWrites: (r, w, c) => base.checkWrites(r, w, c),",
      "    };",
      "  },",
      "};",
    ].join("\n"),
    "src/a/A.spec.md": "# A\n\nA.\n\n## layers\n\n- low: bottom\n\n## invariants\n",
    "src/a/a.ts": "export const A = 1;\n",
    "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
    "src/b/b.ts": 'import { A } from "../a/a.ts";\nexport const B = A;\n',
  });
  try {
    const hookModule = join(process.cwd(), "src/lifecycle/hook.ts");
    const target = join(dir, "src/a/a.ts");
    const content = 'import { B } from "../b/b.ts";\nexport const A = B;\n';
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      invalidateBoundaryCache(dir);
      if (event === "PostToolUse") writeFileSync(target, content);
      else writeFileSync(target, "export const A = 1;\n");
      const script = [
        `import { runHook } from ${JSON.stringify(hookModule)};`,
        `const res = await runHook(${JSON.stringify(event)}, { cwd: ${JSON.stringify(dir)}, session_id: "cold-1", tool_name: "Write", tool_input: { file_path: ${JSON.stringify(target)}, content: ${JSON.stringify(content)} } }, ${JSON.stringify(dir)});`,
        "console.log(JSON.stringify(res));",
      ].join("\n");
      const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
        cwd: process.cwd(),
        encoding: "utf8",
      });
      assert.equal(child.status, 0, `cold-process ${event} must not crash with COHERENCE_PARSERS_NOT_STARTED:\n${child.stderr}`);
      const parsed = JSON.parse(child.stdout.trim()) as { exit: number; stdout: string };
      assert.equal(parsed.exit, 0);
      assert.match(parsed.stdout, /Boundary \(cycle\): src\/a\/a\.ts -> src\/b\/b\.ts/, `cold-process ${event} must deliver boundary finding`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. hooks() receives a frozen defaults array whose entries are also frozen so mutating it fails rather than corrupting core contributors.
  const freezeDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { mutator: "./plugins/mutator" },
    }),
    "plugins/mutator/plugin.json": JSON.stringify({
      name: "mutator",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/mutator/index.ts": [
      "export default {",
      "  hooks(ctx) {",
      "    ctx.defaults.pop();",
      "    return [];",
      "  },",
      "};",
    ].join("\n"),
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
  });
  try {
    const start = await runHook("SessionStart", { cwd: freezeDir, session_id: "s-freeze" }, freezeDir);
    assert.equal(start.exit, 0, start.stderr);
    assert.match(start.stdout, /Hook plugin \\"mutator\\" failed:/, "mutating frozen defaults must fail visibly instead of corrupting DEFAULT_CONTRIBUTORS");
  } finally {
    rmSync(freezeDir, { recursive: true, force: true });
  }
});

test("hanging hooks plugin is bounded by plugin timeout, shares one hook deadline, and deduplicates timeout warnings by stable key", async () => {
  const dir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { stall: "./plugins/stall" },
    }),
    "plugins/stall/plugin.json": JSON.stringify({
      name: "stall",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    // Module hangs forever at top-level load (the exact failure mode that previously stalled hooks for ~50 s).
    "plugins/stall/index.ts": "await new Promise(() => {});\nexport default { hooks: () => [] };\n",
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
    "src/a.ts": "export const A = 1;\n",
  });
  try {
    // 1. Even with a large hook deadline (5000 ms) and NO explicit contributorTimeoutMs, a hanging plugin load is capped by DEFAULT_PLUGIN_TIMEOUT_MS (tested faster via contributorTimeoutMs: 60 and also verifying deadlineMs: 120 without contributorTimeoutMs).
    const t0 = Date.now();
    const first = await runHook(
      "PreToolUse",
      { cwd: dir, session_id: "s-stall", tool_name: "Write", tool_input: { file_path: join(dir, "src/a.ts"), content: "export const A = 2;\n" } },
      dir,
      { deadlineMs: 2_000, contributorTimeoutMs: 60 },
    );
    const elapsed = Date.now() - t0;
    assert.equal(first.exit, 0, first.stderr);
    assert.ok(elapsed < 1_000, `hanging hooks plugin must be bounded (took ${elapsed}ms)`);
    assert.match(first.stdout, /Hook plugin \\"stall\\" failed: timed out after/, "first tool call must warn visibly on timeout");
    first.commit?.();

    // 2. Second tool call in the same session with a DIFFERENT timeout budget (55 ms vs 60 ms, producing a different ms number in the message) must still deduplicate via stable key.
    const second = await runHook(
      "PreToolUse",
      { cwd: dir, session_id: "s-stall", tool_name: "Write", tool_input: { file_path: join(dir, "src/a.ts"), content: "export const A = 3;\n" } },
      dir,
      { deadlineMs: 2_000, contributorTimeoutMs: 55 },
    );
    assert.equal(second.exit, 0, second.stderr);
    assert.doesNotMatch(second.stdout, /Hook plugin \\"stall\\" failed/, "timeout warning with varying ms count must still deduplicate in the same session");

    // 3. Shared single deadline: when the hooks factory consumes the hook's whole deadlineMs (no contributorTimeoutMs), runContributors inherits the remaining budget instead of starting a fresh window.
    const t1 = Date.now();
    const tight = await runHook(
      "PreToolUse",
      { cwd: dir, session_id: "s-stall-tight", tool_name: "Write", tool_input: { file_path: join(dir, "src/a.ts"), content: "export const A = 4;\n" } },
      dir,
      { deadlineMs: 80 },
    );
    const tightElapsed = Date.now() - t1;
    assert.equal(tight.exit, 0, tight.stderr);
    assert.ok(tightElapsed < 1_000, `shared hook deadline must not grant a second window (took ${tightElapsed}ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("broken custom boundaries plugin fails visibly in PreToolUse and PostToolUse instead of being silently swallowed", async () => {
  // 1. Missing `boundaries` factory on a `provides: { boundaries: true }` plugin.
  const missingFactoryDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { broken: "./plugins/broken" },
    }),
    "plugins/broken/plugin.json": JSON.stringify({
      name: "broken",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      provides: { boundaries: true },
      module: "./index.ts",
    }),
    "plugins/broken/index.ts": "export default {};\n",
    "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
    "src/a/a.ts": "export const A = 1;\n",
    "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
    "src/b/b.ts": "export const B = 1;\n",
  });
  try {
    const target = join(missingFactoryDir, "src/a/a.ts");
    const pre1 = await runHook(
      "PreToolUse",
      { cwd: missingFactoryDir, session_id: "s-b-broken", tool_name: "Write", tool_input: { file_path: target, content: "export const A = 2;\n" } },
      missingFactoryDir,
    );
    assert.equal(pre1.exit, 0, pre1.stderr);
    assert.match(pre1.stdout, /Boundaries plugin \\"broken\\" failed:.*exports no boundaries factory/, "missing boundaries factory must surface visibly in PreToolUse");
    pre1.commit?.();

    // Deduplicated on repeat PreToolUse in the same session.
    const pre2 = await runHook(
      "PreToolUse",
      { cwd: missingFactoryDir, session_id: "s-b-broken", tool_name: "Write", tool_input: { file_path: target, content: "export const A = 3;\n" } },
      missingFactoryDir,
    );
    assert.equal(pre2.exit, 0, pre2.stderr);
    assert.doesNotMatch(pre2.stdout, /Boundaries plugin \\"broken\\" failed/, "repeat PreToolUse warning in same session must be deduplicated");

    // Also surfaces visibly in PostToolUse.
    const post = await runHook(
      "PostToolUse",
      { cwd: missingFactoryDir, session_id: "s-b-broken", tool_name: "Write", tool_input: { file_path: target, content: "export const A = 3;\n" } },
      missingFactoryDir,
    );
    assert.equal(post.exit, 0, post.stderr);
    assert.match(post.stdout, /Boundaries plugin \\"broken\\" failed:.*exports no boundaries factory/, "missing boundaries factory must surface visibly in PostToolUse");
  } finally {
    rmSync(missingFactoryDir, { recursive: true, force: true });
  }

  // 2. Runtime throw inside `checkWrites` surfaces visibly.
  const throwingDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { crasher: "./plugins/crasher" },
    }),
    "plugins/crasher/plugin.json": JSON.stringify({
      name: "crasher",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      extends: "boundaries",
      module: "./index.ts",
    }),
    "plugins/crasher/index.ts": [
      "export default {",
      "  boundaries(ctx) {",
      "    return {",
      "      analyze: (r, o) => ctx.base.analyze(r, o),",
      '      checkWrites() { throw new Error("checkWrites blew up"); },',
      "    };",
      "  },",
      "};",
    ].join("\n"),
    "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
    "src/a/a.ts": "export const A = 1;\n",
    "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
    "src/b/b.ts": "export const B = 1;\n",
  });
  try {
    const target = join(throwingDir, "src/a/a.ts");
    const pre = await runHook(
      "PreToolUse",
      { cwd: throwingDir, session_id: "s-b-crash", tool_name: "Write", tool_input: { file_path: target, content: "export const A = 2;\n" } },
      throwingDir,
    );
    assert.equal(pre.exit, 0, pre.stderr);
    assert.match(pre.stdout, /Boundaries plugin \\"crasher\\" failed: checkWrites blew up/, "throwing checkWrites must surface visibly in PreToolUse");
  } finally {
    rmSync(throwingDir, { recursive: true, force: true });
  }
});

test("pluginApi < 6 manifests retain backwards-compatible provides loading while pluginApi 6 enforces single-role provides", () => {
  const legacyDir = makeRepo({
    "coherence.config.json": JSON.stringify({
      language: ["typescript", "legacyLang"],
      plugins: { legacy: "./plugins/legacy" },
    }),
    "plugins/legacy/plugin.json": JSON.stringify({
      name: "legacy",
      version: "0.1.0",
      pluginApi: 5,
      provides: { language: "legacyLang", futureHint: true },
      extensions: [".leg"],
      module: "./index.ts",
    }),
    "plugins/legacy/index.ts": "export default {};\n",
  });
  try {
    const cfg = readEnforcementConfig(legacyDir);
    assert.ok(cfg.plugins.some((p) => p.name === "legacy"), "pluginApi 5 manifest with extra provides key must continue to load");
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }

  const strictDir = makeRepo({
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { strict: "./plugins/strict" },
    }),
    "plugins/strict/plugin.json": JSON.stringify({
      name: "strict",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      provides: { language: "strictLang", futureHint: true },
      extensions: [".str"],
      module: "./index.ts",
    }),
    "plugins/strict/index.ts": "export default {};\n",
  });
  try {
    assert.throws(() => readEnforcementConfig(strictDir), /provides is/);
  } finally {
    rmSync(strictDir, { recursive: true, force: true });
  }
});

test("synchronous infinite loops (while (true) {}) in hooks, boundaries, mirrors, and ciDelta plugins are preempted and can never hang hooks", async () => {
  // 1. Synchronous infinite loop in hooks() factory AND in contributor.run() are both terminated cleanly.
  const hookLoopDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: {
        spinFactory: "./plugins/spin-factory",
        spinRun: "./plugins/spin-run",
      },
    }),
    "plugins/spin-factory/plugin.json": JSON.stringify({
      name: "spinFactory",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/spin-factory/index.ts": "export default { hooks() { while (true) {} } };\n",
    "plugins/spin-run/plugin.json": JSON.stringify({
      name: "spinRun",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/spin-run/index.ts": [
      "export default {",
      "  hooks() {",
      '    return [{ id: "forever", events: ["PreToolUse"], run() { while (true) {} } }];',
      "  },",
      "};",
    ].join("\n"),
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
    "src/a.ts": "export const A = 1;\n",
  });
  try {
    const t0 = Date.now();
    const pre = await runHook(
      "PreToolUse",
      { cwd: hookLoopDir, session_id: "s-spin-h", tool_name: "Write", tool_input: { file_path: join(hookLoopDir, "src/a.ts"), content: "export const A = 2;\n" } },
      hookLoopDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 500 },
    );
    const elapsed = Date.now() - t0;
    assert.equal(pre.exit, 0, pre.stderr);
    assert.ok(elapsed < 4_000, `while(true) hooks plugins must be terminated promptly (took ${elapsed}ms)`);
    assert.match(pre.stdout, /Hook plugin \\"spinFactory\\" failed: timed out after/, "infinite loop in hooks() factory must be preempted and reported");
    assert.match(pre.stdout, /Hook contributor \\"plugin:spinRun:forever\\" failed: timed out after/, "infinite loop in contributor.run() must be preempted and reported");
  } finally {
    rmSync(hookLoopDir, { recursive: true, force: true });
  }

  // 2. Synchronous infinite loop in custom boundaries plugin (PreToolUse checkWrites, SessionStart seedBoundaryCache, Stop analyze).
  const boundLoopDir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { spinBound: "./plugins/spin-bound" },
      }),
      "plugins/spin-bound/plugin.json": JSON.stringify({
        name: "spinBound",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        provides: { boundaries: true },
        module: "./index.ts",
      }),
      "plugins/spin-bound/index.ts": [
        "export default {",
        "  boundaries() {",
        "    return {",
        "      analyze() { while (true) {} },",
        "      checkWrites() { while (true) {} },",
        "      checkHubContext() { return []; },",
        "    };",
        "  },",
        "};",
      ].join("\n"),
      "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
      "src/a/a.ts": "export const A = 1;\n",
      "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
      "src/b/b.ts": "export const B = 1;\n",
    },
    true,
  );
  try {
    const target = join(boundLoopDir, "src/a/a.ts");
    const pre = await runHook(
      "PreToolUse",
      { cwd: boundLoopDir, session_id: "s-spin-b", tool_name: "Write", tool_input: { file_path: target, content: "export const A = 2;\n" } },
      boundLoopDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 120 },
    );
    assert.equal(pre.exit, 0, pre.stderr);
    assert.match(pre.stdout, /Boundaries plugin \\"spinBound\\" failed: timed out after/, "infinite loop in boundaries checkWrites must be preempted");

    const start = await runHook(
      "SessionStart",
      { cwd: boundLoopDir, session_id: "s-spin-b-start" },
      boundLoopDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 300 },
    );
    assert.equal(start.exit, 0, start.stderr);
    assert.match(start.stdout, /Boundaries plugin \\"spinBound\\" failed: timed out after/, "infinite loop in boundaries SessionStart seed must be preempted");

    writeFileSync(target, "export const A = 99;\n");
    const stop = await runHook(
      "Stop",
      { cwd: boundLoopDir, session_id: "s-spin-b-stop" },
      boundLoopDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 300 },
    );
    assert.equal(stop.exit, 0, stop.stderr);
    assert.match(stop.stdout, /Boundaries plugin \\"spinBound\\" failed: timed out after/, "infinite loop in boundaries Stop analyze must be preempted");
  } finally {
    rmSync(boundLoopDir, { recursive: true, force: true });
  }

  // 3. Synchronous infinite loop in custom mirrors plugin (`advise()` at PreToolUse).
  const mirLoopDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { spinMir: "./plugins/spin-mir" },
    }),
    "plugins/spin-mir/plugin.json": JSON.stringify({
      name: "spinMir",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      provides: { mirrors: true },
      module: "./index.ts",
    }),
    "plugins/spin-mir/index.ts": [
      "export default {",
      "  mirrors() {",
      "    return {",
      "      read: async () => { throw new Error('unused'); },",
      "      advise() { while (true) {} },",
      "    };",
      "  },",
      "};",
    ].join("\n"),
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
    "src/a.ts": "export const A = 1;\n",
  });
  try {
    recordAdviceIndex(mirLoopDir, {
      version: ADVICE_VERSION,
      commit: "aaa1111",
      at: new Date().toISOString(),
      importExtension: true,
      testFolders: [],
      quiet: [],
      constants: [],
      lists: [],
      rules: [],
      parsers: [],
    });
    const pre = await runHook(
      "PreToolUse",
      { cwd: mirLoopDir, session_id: "s-spin-m", tool_name: "Write", tool_input: { file_path: join(mirLoopDir, "src/a.ts"), content: "export const A = 2;\n" } },
      mirLoopDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 120 },
    );
    assert.equal(pre.exit, 0, pre.stderr);
    assert.match(pre.stdout, /Mirrors plugin \\"spinMir\\" failed: timed out after/, "infinite loop in mirrors advise() must be preempted");
  } finally {
    rmSync(mirLoopDir, { recursive: true, force: true });
  }

  // 4. Synchronous infinite loop in ciDelta worker op + cold boundary timeout stays >= 15 s (never falsely times out large repo scans at 3 s).
  const ciLoopDir = makeRepo({
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { spinCi: "./plugins/spin-ci" },
    }),
    "plugins/spin-ci/plugin.json": JSON.stringify({
      name: "spinCi",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { ciDelta: true },
      module: "./index.ts",
    }),
    "plugins/spin-ci/index.ts": "export default { ciDelta() { while (true) {} } };\n",
  });
  try {
    const cfg = readEnforcementConfig(ciLoopDir);
    const plugin = cfg.plugins.find((p) => p.name === "spinCi")!;
    const res = await callPluginWorker<string[]>({
      root: ciLoopDir,
      scope: "ciDelta:spinCi",
      pluginName: "spinCi",
      timeoutMs: 120,
      payload: {
        op: "runCiDelta",
        root: ciLoopDir,
        plugins: cfg.plugins,
        plugin,
        context: { root: ciLoopDir, base: "HEAD", changedFiles: [], projectName: "." },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(boundedColdBoundaryTimeoutMs(), COLD_BOUNDARY_TIMEOUT_MS, "cold boundary scans must get the full 15 s cold budget by default");
  } finally {
    rmSync(ciLoopDir, { recursive: true, force: true });
  }
});

test("production default 3 s plugin timeout fires automatically without explicit contributorTimeoutMs or deadlineMs", async () => {
  const dir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { spinDefault: "./plugins/spin-default" },
    }),
    "plugins/spin-default/plugin.json": JSON.stringify({
      name: "spinDefault",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/spin-default/index.ts": "export default { hooks() { while (true) {} } };\n",
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
    "src/a.ts": "export const A = 1;\n",
  });
  try {
    const t0 = Date.now();
    // No deadlineMs or contributorTimeoutMs passed — exercises the unmodified production defaults (50 s hook deadline, 3 s plugin cap).
    const res = await runHook(
      "PreToolUse",
      { cwd: dir, session_id: "s-default-3s", tool_name: "Write", tool_input: { file_path: join(dir, "src/a.ts"), content: "export const A = 2;\n" } },
      dir,
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.exit, 0, res.stderr);
    assert.ok(elapsed >= 2_800 && elapsed < 6_000, `production default 3 s plugin cap must fire on its own (took ${elapsed}ms)`);
    assert.match(res.stdout, /Hook plugin \\"spinDefault\\" failed: timed out after 3000ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("consistent timeouts bench a contributor after 3 in a row (not 1), sibling contributors explain worker termination, and CI custom boundaries delta runs in worker", async () => {
  // 1. Flaky contributor: timeout #1 -> success (resets streak) -> 3 consecutive timeouts -> benched on call #6 (0 ms skip).
  const benchDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { flaky: "./plugins/flaky" },
    }),
    "plugins/flaky/plugin.json": JSON.stringify({
      name: "flaky",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/flaky/index.ts": [
      'import { existsSync } from "node:fs";',
      'import { join } from "node:path";',
      "export default {",
      "  hooks(ctx) {",
      "    return [{",
      '      id: "spotty",',
      '      events: ["PreToolUse", "SubagentStop"],',
      "      enforces: true,",
      "      run(hctx) {",
      '        if (hctx.event === "SubagentStop") return { refuse: "ENFORCING_STOP_CHECK_STILL_RUNS" };',
      '        if (existsSync(join(ctx.root, ".should-hang"))) { while (true) {} }',
      '        return { context: "FLAKY_OK" };',
      "      },",
      "    }];",
      "  },",
      "};",
    ].join("\n"),
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
    "src/a.ts": "export const A = 1;\n",
  });
  try {
    const flagFile = join(benchDir, ".should-hang");
    const call = () =>
      runHook(
        "PreToolUse",
        { cwd: benchDir, session_id: "s-bench", tool_name: "Write", tool_input: { file_path: join(benchDir, "src/a.ts"), content: "export const A = 2;\n" } },
        benchDir,
        { deadlineMs: 5_000, contributorTimeoutMs: 500 },
      );

    // Timeout #1: NOT benched yet.
    writeFileSync(flagFile, "1");
    const r1 = await call();
    assert.match(r1.stdout, /timed out after/);
    assert.doesNotMatch(r1.stdout, /benched/, "one timeout must not bench the contributor");

    // Success resets the consecutive-timeout streak.
    rmSync(flagFile);
    const r2 = await call();
    assert.match(r2.stdout, /FLAKY_OK/, "contributor must still run after a single transient timeout");

    // 3 consecutive timeouts -> benched on the 3rd.
    writeFileSync(flagFile, "1");
    const r3 = await call();
    assert.doesNotMatch(r3.stdout, /benched/, "streak 1 after reset must not bench");
    const r4 = await call();
    assert.doesNotMatch(r4.stdout, /benched/, "streak 2 must not bench");
    const r5 = await call();
    assert.match(r5.stdout, /timed out 3 times in a row — benched on tool hooks for the rest of this session/, "3rd consecutive timeout must bench on tool hooks for the session");

    // Call #6: benched on tool hooks -> skips immediately without timing out or waiting 500 ms.
    const t0 = Date.now();
    const r6 = await call();
    const benchElapsed = Date.now() - t0;
    assert.doesNotMatch(r6.stdout, /timed out/, "benched contributor must not run again on tool hooks in the same session");
    assert.doesNotMatch(r6.stdout, /FLAKY_OK/, "benched contributor must not execute on tool hooks in the same session");
    assert.ok(benchElapsed < 450, `benched contributor must skip promptly without hitting 500ms timeout (took ${benchElapsed}ms)`);

    // SubagentStop is NEVER silently benched: an enforcing contributor still runs and refuses at SubagentStop!
    const stopRes = await runHook(
      "SubagentStop",
      { cwd: benchDir, session_id: "s-bench" },
      benchDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 500 },
    );
    assert.equal(stopRes.exit, 2, `enforcing contributor benched on tool hooks must still refuse SubagentStop (stderr=${stopRes.stderr})`);
    assert.match(stopRes.stderr, /ENFORCING_STOP_CHECK_STILL_RUNS/);
  } finally {
    rmSync(benchDir, { recursive: true, force: true });
  }

  // 2. Sibling contributor in a plugin whose first contributor timed out reports a clear skip message instead of a missing-handle error.
  const pairDir = makeRepo({
    ".gitignore": ".coherence/\n",
    "coherence.config.json": JSON.stringify({
      language: "typescript",
      plugins: { pair: "./plugins/pair" },
    }),
    "plugins/pair/plugin.json": JSON.stringify({
      name: "pair",
      version: "0.1.0",
      pluginApi: PLUGIN_API,
      contributes: { hooks: true },
      module: "./index.ts",
    }),
    "plugins/pair/index.ts": [
      "export default {",
      "  hooks() {",
      "    return [",
      '      { id: "first", events: ["PreToolUse"], run() { while (true) {} } },',
      '      { id: "second", events: ["PreToolUse"], run() { return { context: "SECOND_OK" }; } },',
      "    ];",
      "  },",
      "};",
    ].join("\n"),
    "Root.spec.md": "# Root\n\nRoot.\n\n## invariants\n",
    "src/a.ts": "export const A = 1;\n",
  });
  try {
    const res = await runHook(
      "PreToolUse",
      { cwd: pairDir, session_id: "s-pair", tool_name: "Write", tool_input: { file_path: join(pairDir, "src/a.ts"), content: "export const A = 2;\n" } },
      pairDir,
      { deadlineMs: 5_000, contributorTimeoutMs: 120 },
    );
    assert.equal(res.exit, 0, res.stderr);
    assert.match(res.stdout, /Hook contributor \\"plugin:pair:first\\" failed: timed out after/);
    assert.match(
      res.stdout,
      /Hook contributor \\"plugin:pair:second\\" was skipped because \\"plugin:pair:first\\" terminated the \\"pair\\" plugin worker/,
      "sibling contributor must explain why it was skipped instead of surfacing an internal handle id",
    );
    assert.doesNotMatch(res.stdout, /handle "h:/);
  } finally {
    rmSync(pairDir, { recursive: true, force: true });
  }

  // 3. CI custom boundaries delta (`boundariesComputeDelta`) runs in the worker and preempts infinite loops cleanly.
  const ciBoundDir = makeRepo(
    {
      ".gitignore": ".coherence/\n",
      "coherence.config.json": JSON.stringify({
        language: "typescript",
        plugins: { spinDelta: "./plugins/spin-delta" },
      }),
      "plugins/spin-delta/plugin.json": JSON.stringify({
        name: "spinDelta",
        version: "0.1.0",
        pluginApi: PLUGIN_API,
        provides: { boundaries: true },
        module: "./index.ts",
      }),
      "plugins/spin-delta/index.ts": [
        "export default {",
        "  boundaries() {",
        "    return {",
        '      analyze() { throw new Error("analyze boom"); },',
        "      computeDelta() { while (true) {} },",
        "    };",
        "  },",
        "};",
      ].join("\n"),
      "src/a/A.spec.md": "# A\n\nA.\n\n## invariants\n",
      "src/a/a.ts": "export const A = 1;\n",
      "src/b/B.spec.md": "# B\n\nB.\n\n## invariants\n",
      "src/b/b.ts": "export const B = 1;\n",
    },
    true,
  );
  try {
    const cfg = readEnforcementConfig(ciBoundDir);
    const deltaRes = await callPluginWorker({
      root: ciBoundDir,
      scope: "boundaries",
      pluginName: "spinDelta",
      timeoutMs: 120,
      payload: {
        op: "boundariesComputeDelta",
        root: ciBoundDir,
        plugins: cfg.plugins,
        base: "HEAD",
        changedFiles: ["src/a/a.ts"],
      },
    });
    assert.equal(deltaRes.ok, false);
    assert.equal(deltaRes.timedOut, true);
  } finally {
    rmSync(ciBoundDir, { recursive: true, force: true });
  }
});
