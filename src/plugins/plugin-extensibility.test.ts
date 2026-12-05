/**
 * End-to-end tests enforcing that Coherence's boundary, hub-context,
 * hook-middleware, CI-delta, and migration signals are tractable for third-party
 * plugins to implement, augment (`extends`), or replace (`provides`) using only
 * `@posthog/coherence/plugin` — and language-agnostic for custom language plugins.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeBoundaries, boundariesCommand, refreshBoundaryCache } from "../economy/boundaries.ts";
import { appendRun } from "../enforcement/record.ts";
import { buildReport } from "../lifecycle/ci-report.ts";
import { runHook } from "../lifecycle/hook.ts";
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
