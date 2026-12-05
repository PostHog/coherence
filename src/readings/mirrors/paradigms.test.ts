import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import type * as TS from "typescript";
import { runHook } from "../../lifecycle/hook.ts";
import { ADVICE_VERSION, adviceFor, adviceStopText, loadAdvice, recordAdviceIndex, tuningOf, tuningProposals, type AdviceIndex } from "./advice.ts";
import { mirrorsCommand } from "./cli.ts";
import { extractImports, formatMigrationImport, isSameLogicalSymbol } from "./import-scan.ts";
import { adviceMigrationsOf, annotateMigrationProgress, detectStackedMigrations, mineMigrations, parseGitMigrationLog, readMigrations, trackedModulesOf, tsAliasesOf, type CommitImportDiff } from "./migrations.ts";
import { paradigmsText } from "./policy.ts";
import { orientMirrorText } from "./recorded.ts";
import { effectMotifsOf, extractEffectFunctions } from "./motifs.ts";

function makeRepo(commits: readonly Record<string, string | null>[]): string {
  const root = mkdtempSync(join(tmpdir(), "coherence-paradigms-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  commits.forEach((files, idx) => {
    for (const [rel, text] of Object.entries(files)) {
      const full = join(root, rel);
      if (text === null) rmSync(full, { force: true });
      else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, text);
      }
    }
    git("add", "-A");
    git("commit", "-q", "-m", `step ${idx + 1}`);
  });
  return root;
}

test("multi-line Python parenthesized reformatting and unrelated TS default exports never mint false migration arrows", () => {
  // Ruff/Black reformatting single-line `from mod import A, B` to parenthesized multi-line keeps identical imports.
  const single = "from products.warehouse.source_config import DataWarehouseSourceCategory, SourceConfig\n";
  const multi = "from products.warehouse.source_config import (\n    DataWarehouseSourceCategory,\n    SourceConfig,\n)\n";
  assert.deepEqual([...extractImports("a.py", single)].sort(), [...extractImports("a.py", multi)].sort());

  const diffLog = [
    "COHERENCE_COMMIT 1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "diff --git a/products/sources/a.py b/products/sources/a.py",
    "+++ b/products/sources/a.py",
    "-from products.warehouse.source_config import DataWarehouseSourceCategory, SourceConfig",
    "+from products.warehouse.source_config import (",
    "+    DataWarehouseSourceCategory,",
    "+    SourceConfig,",
    "+)",
    "+from products.warehouse.typings import SourceInputs",
  ].join("\n");
  const parsed = parseGitMigrationLog(diffLog);
  assert.equal(parsed[0]!.files[0]!.removed.size, 0, "reformatted multi-line import has zero removals");
  assert.deepEqual([...parsed[0]!.files[0]!.added], ["products.warehouse.typings::SourceInputs"]);

  // Default exports match as same-symbol ONLY when module basenames match.
  assert.equal(isSameLogicalSymbol("src/components/Link::default", "src/components/Products/ReaderViewProduct::default"), false);
  assert.equal(isSameLogicalSymbol("src/components/PocketGuides/LearnPage::default", "src/components/Learn/LearnPage::default"), true);

  // Unrelated default exports whose source is still growing (netDelta >= 0) are rejected.
  const commits: CommitImportDiff[] = [1, 2, 3, 4].map((n) => ({
    sha: `aaaa00${n}`,
    files: [
      { file: `src/pages/p${n}.tsx`, language: "ts", isNew: false, removed: new Set(["src/components/Link::default"]), added: new Set(["src/components/ReaderView::default"]) },
      { file: `src/pages/new${n}.tsx`, language: "ts", isNew: true, removed: new Set(), added: new Set(["src/components/Link::default"]) },
    ],
  }));
  assert.deepEqual(mineMigrations(commits), []);

  // Multi-line TS imports skip `import type` and parse named + default bindings accurately.
  const tsImports = extractImports("src/a/x.ts", 'import type { Foo } from "./types.ts";\nimport {\n  spawnSync,\n  type SpawnOptions,\n  execFile as ef,\n} from "node:child_process";\n');
  assert.deepEqual([...tsImports].sort(), ["node:child_process::execFile", "node:child_process::spawnSync"]);
});

test("scoped migration arrows mine directional replacements, enforce netDelta < 0 for non-same-symbol swaps, and guard PreToolUse inside scope", async () => {
  // 1. Non-same-symbol swap passes when shrinking (netDelta < 0) and spans >= 4 files / >= 2 commits.
  const shrinking: CommitImportDiff[] = [
    {
      sha: "1111111",
      files: [1, 2].map((n) => ({
        file: `frontend/src/scenes/s${n}.tsx`,
        language: "ts",
        isNew: false,
        removed: new Set(["frontend/src/lib/eventUsageLogic::eventUsageLogic"]),
        added: new Set(["posthog-js::default"]),
      })),
    },
    {
      sha: "2222222",
      files: [3, 4].map((n) => ({
        file: `frontend/src/scenes/s${n}.tsx`,
        language: "ts",
        isNew: false,
        removed: new Set(["frontend/src/lib/eventUsageLogic::eventUsageLogic"]),
        added: new Set(["posthog-js::default"]),
      })),
    },
  ];
  const mined = mineMigrations(shrinking);
  assert.equal(mined.length, 1);
  assert.equal(mined[0]!.from, "frontend/src/lib/eventUsageLogic::eventUsageLogic");
  assert.equal(mined[0]!.to, "posthog-js::default");
  assert.equal(mined[0]!.scope, "frontend/src/scenes");
  assert.equal(mined[0]!.netDelta, -4);

  // Non-same-symbol swap rejects ambiguous 2x2 swaps, <4 files, and single-commit swaps.
  const ambiguous: CommitImportDiff[] = [1, 2].map((c) => ({
    sha: `amb000${c}`,
    files: [1, 2].map((n) => ({
      file: `src/f${c}_${n}.ts`,
      language: "ts",
      isNew: false,
      removed: new Set(["old/a::A", "old/b::B"]),
      added: new Set(["new/c::C", "new/d::D"]),
    })),
  }));
  assert.deepEqual(mineMigrations(ambiguous), [], "ambiguous 2x2 unmatched swaps never mint Cartesian arrows");
  assert.deepEqual(mineMigrations(shrinking.slice(0, 1)), [], "non-same-symbol swap under 2 commits is rejected");
  assert.deepEqual(
    mineMigrations([shrinking[0]!, { sha: "2222222", files: [shrinking[1]!.files[0]!] }]),
    [],
    "non-same-symbol swap under 4 files is rejected"
  );

  // 2. End-to-end git repo: external wrapper migration in src/ and facade migration scoped to plugins/.
  const root = makeRepo([
    {
      "coherence.config.json": JSON.stringify({ name: "migtest" }),
      "src/lifecycle/work-meter.ts": 'import { spawnSync as raw } from "node:child_process";\nexport const spawnSync = raw;\n',
      "src/adapters/util.ts": "export const helper = (): number => 1;\n",
      "src/plugins/api.ts": 'export { helper } from "../adapters/util.ts";\n',
      "src/a.ts": 'import { spawnSync } from "node:child_process";\nexport const a = () => spawnSync("echo");\n',
      "src/b.ts": 'import { spawnSync } from "node:child_process";\nexport const b = () => spawnSync("echo");\n',
      "plugins/one/p1.ts": 'import { helper } from "../../src/adapters/util.ts";\nexport const p1 = helper;\n',
      "plugins/two/p2.ts": 'import { helper } from "../../src/adapters/util.ts";\nexport const p2 = helper;\n',
      "plugins/three/p3.ts": 'import { helper } from "../../src/adapters/util.ts";\nexport const p3 = helper;\n',
    },
    {
      "src/a.ts": 'import { spawnSync } from "./lifecycle/work-meter.ts";\nexport const a = () => spawnSync("echo");\n',
      "src/b.ts": 'import { spawnSync } from "./lifecycle/work-meter.ts";\nexport const b = () => spawnSync("echo");\n',
      "plugins/one/p1.ts": 'import { helper } from "../../src/plugins/api.ts";\nexport const p1 = helper;\n',
      "plugins/two/p2.ts": 'import { helper } from "../../src/plugins/api.ts";\nexport const p2 = helper;\n',
      "plugins/three/p3.ts": 'import { helper } from "../../src/plugins/api.ts";\nexport const p3 = helper;\n',
    },
  ]);

  try {
    const io = { out: (): void => {}, err: (): void => {} };
    assert.equal(await mirrorsCommand(root, [], io), 0);
    const { arrows, note } = await readMigrations(root, "HEAD", [
      "src/lifecycle/work-meter.ts", "src/adapters/util.ts", "src/plugins/api.ts",
      "src/a.ts", "src/b.ts", "plugins/one/p1.ts", "plugins/two/p2.ts", "plugins/three/p3.ts",
    ]);
    assert.equal(note, undefined);
    assert.ok(arrows.some((a) => a.from === "node:child_process::spawnSync" && a.to === "src/lifecycle/work-meter::spawnSync" && a.scope === "src" && a.targetFile === "src/lifecycle/work-meter.ts"));
    assert.ok(arrows.some((a) => a.from === "src/adapters/util::helper" && a.to === "src/plugins/api::helper" && a.scope === "plugins" && a.targetFile === "src/plugins/api.ts"));

    // Diff-line bound is reported via `note` instead of silently looking like 0 arrows.
    const bounded = await readMigrations(root, "HEAD", ["src/a.ts"], { maxLines: 1 });
    assert.match(bounded.note ?? "", /diff-line bound/i, "hitting maxLines reports a note rather than silently truncating");

    // Path aliases (~/...) and baseUrl imports (scenes/...) resolve liveness via tsconfig.json and keep their alias verbatim in suggestions.
    const aliases = tsAliasesOf(new Map([
      ["frontend/tsconfig.json", '// PostHog-style tsconfig\n{\n  "compilerOptions": {\n    "baseUrl": "./src",\n    "paths": {\n      "~/*": ["./src/*"],\n    },\n  }\n}\n'],
    ]));
    const aliasTracked = trackedModulesOf([
      "products/bi/frontend/types.ts",
      "frontend/src/queries/schema/schema-bi.ts",
      "frontend/src/scenes/insights/Insight.tsx",
    ], aliases);
    const aliasCommits: CommitImportDiff[] = [
      {
        sha: "aaaa111",
        files: [1, 2, 3].map((n) => ({
          file: `products/bi/frontend/p${n}.tsx`,
          language: "ts",
          isNew: false,
          removed: new Set(["products/bi/frontend/types::BIDataSource", "products/bi/frontend/types::DeadAlias", "products/bi/frontend/types::DeadScene"]),
          added: new Set(["~/queries/schema/schema-bi::BIDataSource", "~/queries/schema/gone::DeadAlias", "scenes/deleted/Gone::DeadScene"]),
        })),
      },
    ];
    const aliasArrows = mineMigrations(aliasCommits, aliasTracked);
    assert.equal(aliasArrows.length, 1, "dead ~/ and baseUrl scenes/ targets are filtered out while live ~/ target survives");
    assert.equal(aliasArrows[0]!.to, "~/queries/schema/schema-bi::BIDataSource");
    assert.equal(aliasArrows[0]!.targetFile, "frontend/src/queries/schema/schema-bi.ts");
    assert.equal(
      formatMigrationImport(aliasArrows[0]!, "products/bi/frontend/New.tsx", false),
      'import { BIDataSource } from "~/queries/schema/schema-bi"',
      "path alias is preserved verbatim, never turned into ../../../~/..."
    );
    assert.equal(
      formatMigrationImport({ language: "ts", to: "scenes/insights/Insight::Insight", targetFile: "frontend/src/scenes/insights/Insight.tsx" }, "products/bi/frontend/New.tsx", false),
      'import { Insight } from "scenes/insights/Insight"',
      "baseUrl import is preserved verbatim"
    );
    assert.equal(
      formatMigrationImport({ language: "ts", to: "lodash/fp::map" }, "src/pages/Home.ts", false),
      'import { map } from "lodash/fp"',
      "npm subpath package import is preserved verbatim"
    );
    assert.equal(
      formatMigrationImport({ language: "ts", to: "posthog-js::default" }, "src/pages/Home.ts", false),
      'import posthogJs from "posthog-js"',
      "hyphenated package default import formats as a valid JS identifier"
    );

    // Tie-break: a same-symbol arrow beats a non-same-symbol swap even when the weaker swap touched more files.
    const chosen = adviceMigrationsOf([
      { from: "old::foo", to: "new/a::foo", language: "ts", sameSymbol: true, files: 3, commits: ["aaa"], directionality: 1, netDelta: -3, scope: "src", liveSource: true, liveTarget: true },
      { from: "old::foo", to: "new/b::bar", language: "ts", sameSymbol: false, files: 9, commits: ["bbb"], directionality: 1, netDelta: -9, scope: "src", liveSource: true, liveTarget: true },
    ]);
    assert.equal(chosen.length, 1);
    assert.equal(chosen[0]!.to, "new/a::foo", "sameSymbol beats non-sameSymbol regardless of file count");

    // Exact targetFile paths preserve .tsx and /index.ts when importExtension is true, and strip cleanly when false.
    assert.equal(
      formatMigrationImport({ language: "ts", to: "src/ui/Card::Card", targetFile: "src/ui/Card.tsx" }, "src/pages/Home.tsx", true),
      'import { Card } from "../ui/Card.tsx"'
    );
    assert.equal(
      formatMigrationImport({ language: "ts", to: "src/ui/card::Card", targetFile: "src/ui/card/index.ts" }, "src/pages/Home.tsx", true),
      'import { Card } from "../ui/card/index.ts"'
    );
    assert.equal(
      formatMigrationImport({ language: "ts", to: "src/ui/card::Card", targetFile: "src/ui/card/index.ts" }, "src/pages/Home.tsx", false),
      'import { Card } from "../ui/card"'
    );

    // PreToolUse warns when a new src/ file (with internal imports) resurrects node:child_process::spawnSync.
    const res = await runHook(
      "PreToolUse",
      {
        session_id: "mig-session",
        cwd: root,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: join(root, "src/c.ts"),
          content: 'import { spawnSync } from "node:child_process";\nimport { a } from "./a.ts";\nexport const c = () => [a(), spawnSync("echo")];\n',
        },
      },
      root,
      { refresh: async () => {}, mirrors: () => {} }
    );
    res.commit?.();
    assert.equal(res.exit, 0);
    assert.doesNotMatch(res.stdout, /permissionDecision|"decision"|"block"|"deny"/);
    const parsedOut = JSON.parse(res.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
    assert.match(parsedOut.hookSpecificOutput?.additionalContext ?? "", /Migration: `node:child_process::spawnSync` was migrated to `src\/lifecycle\/work-meter::spawnSync`/);

    // Declining a migration by writing it a second time proposes tuning in adviceStopText without mangling it as a restatement.
    const resAgain = await runHook(
      "PreToolUse",
      {
        session_id: "mig-session",
        cwd: root,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: join(root, "src/d.ts"),
          content: 'import { spawnSync } from "node:child_process";\nimport { a } from "./a.ts";\nexport const d = () => [a(), spawnSync("echo")];\n',
        },
      },
      root,
      { refresh: async () => {}, mirrors: () => {} }
    );
    resAgain.commit?.();
    assert.equal(resAgain.stdout, "", "declined migration stays silent on the second write");
    const stopAfterDecline = adviceStopText(root, "mig-session");
    assert.match(stopAfterDecline, /^Tuning: declined advice;.*restatements\.advice\.values "\^node:child_process::spawnSync\$"/);
    assert.doesNotMatch(stopAfterDecline, /wrote a fact more than once|child_process \(node/, "declined migrations never emit mangled restatement stop lines");

    // Scope isolation: src/ core file importing src/adapters/util::helper stays silent (arrow is scoped to plugins/).
    const outsideScope = await runHook(
      "PreToolUse",
      {
        session_id: "mig-session-2",
        cwd: root,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: join(root, "src/core.ts"),
          content: 'import { helper } from "./adapters/util.ts";\nexport const core = helper;\n',
        },
      },
      root,
      { refresh: async () => {}, mirrors: () => {} }
    );
    assert.equal(outsideScope.stdout, "", "plugins-scoped arrow never fires inside src/");

    // Self-contained standalone TS script (0 internal imports) stays silent when target is internal (d-7ff83726).
    const standalone = await runHook(
      "PreToolUse",
      {
        session_id: "mig-session-3",
        cwd: root,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: join(root, "src/standalone.ts"),
          content: 'import { spawnSync } from "node:child_process";\nexport const run = () => spawnSync("echo");\n',
        },
      },
      root,
      { refresh: async () => {}, mirrors: () => {} }
    );
    assert.equal(standalone.stdout, "", "standalone script with zero internal imports stays quiet");

    // Delta-only: editing a file that ALREADY imported node:child_process::spawnSync stays silent.
    const loaded = loadAdvice(root)!;
    const existing = 'import { spawnSync } from "node:child_process";\nimport { a } from "./a.ts";\nexport const c = () => spawnSync("echo");\n';
    assert.deepEqual(adviceFor(loaded, "src/c.ts", `${existing}\nexport const extra = 1;\n`, existing), []);

    // Shell-changed file (PostToolUse Bash): a new file written by a shell command gets migration advice.
    writeFileSync(join(root, "src/shell-written.ts"), 'import { spawnSync } from "node:child_process";\nimport { a } from "./a.ts";\nexport const s = () => [a(), spawnSync("echo")];\n');
    const shellRes = await runHook(
      "PostToolUse",
      { session_id: "mig-shell-session", cwd: root, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "node gen.js" }, tool_response: {} },
      root,
      { refresh: async () => {}, mirrors: () => {} }
    );
    assert.match(shellRes.stdout, /Migration: `node:child_process::spawnSync` was migrated to `src\/lifecycle\/work-meter::spawnSync`/, "shell-written files also receive migration advice");

    // Python resurrection advice works in PreToolUse when the kept index holds Python migration arrows.
    const pyIndex: AdviceIndex = {
      version: ADVICE_VERSION,
      commit: "abc1234",
      at: new Date().toISOString(),
      importExtension: true,
      testFolders: ["tests"],
      quiet: [],
      constants: [],
      lists: [],
      rules: [],
      parsers: [],
      migrations: adviceMigrationsOf([
        {
          from: "products.alerts.contracts::DestinationType",
          to: "products.alerts_platform.contracts::DestinationType",
          language: "py",
          sameSymbol: true,
          files: 8,
          commits: ["abc1234"],
          directionality: 1,
          netDelta: -8,
          scope: "products",
          liveSource: true,
          liveTarget: true,
        },
      ]),
    };
    const pyRoot = mkdtempSync(join(tmpdir(), "coherence-py-advice-"));
    try {
      recordAdviceIndex(pyRoot, pyIndex);
      const pyLoaded = loadAdvice(pyRoot)!;
      const pyHit = adviceFor(pyLoaded, "products/foo/handler.py", "from products.alerts.contracts import DestinationType\n");
      assert.equal(pyHit.length, 1);
      assert.match(pyHit[0]!.text, /from products\.alerts_platform\.contracts import DestinationType/);
      assert.deepEqual(adviceFor(pyLoaded, "products/foo/test_handler.py", "from products.alerts.contracts import DestinationType\n"), [], "Python test files stay quiet");

      // Tuned like every class: off by class, or a values pattern the retired import matches; anything else leaves it speaking, and a decline proposes the pattern.
      const write = "from products.alerts.contracts import DestinationType\n";
      const tuned = (tuning: Parameters<typeof tuningOf>[0]) => {
        const t = tuningOf(tuning);
        assert.notEqual(typeof t, "string");
        return adviceFor({ ...pyLoaded, tuning: t as Exclude<typeof t, string> }, "products/foo/handler.py", write);
      };
      assert.equal(tuned({ restatements: { advice: { off: ["migration"] } } }).length, 0, "off: migration silences it");
      assert.equal(tuned({ restatements: { advice: { values: ["^products\\.alerts\\.contracts::"] } } }).length, 0, "a restatements.advice.values pattern on the retired import silences it");
      assert.equal(tuned({ restatements: { values: ["^products\\.alerts\\.contracts::"] } }).length, 1, "count-level restatements.values never mutes migration arrows");
      assert.equal(tuned({ restatements: { advice: { values: ["^other::"], off: ["constant"] } } }).length, 1, "an entry naming something else leaves it speaking");
      const [proposal] = tuningProposals([{ cls: "migration", file: "products/foo/handler.py", home: pyHit[0]!.home, values: pyHit[0]!.values, how: "again" }]);
      assert.deepEqual([proposal?.key, proposal?.entry], ["restatements.advice.values", "^products\\.alerts\\.contracts::DestinationType$"]);
    } finally {
      rmSync(pyRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bounded side-effect motifs catch repeated boundary protocols, name existing wrappers, and exclude pure JSON / timer / UI noise", () => {
  const files: Record<string, string> = {
    "src/shared/atomic.ts": 'import { mkdirSync, renameSync, writeFileSync } from "node:fs";\nexport function writeAtomically(p: string, t: string) { mkdirSync(p); writeFileSync(p, t); renameSync(p, p); }\n',
    "src/a.ts": 'import { mkdirSync, renameSync, writeFileSync } from "node:fs";\nexport function saveA(p: string, t: string) { mkdirSync(p); writeFileSync(p, t); renameSync(p, p); }\n',
    "src/b.ts": 'import { mkdirSync, renameSync, writeFileSync } from "node:fs";\nexport function saveB(p: string, t: string) { mkdirSync(p); writeFileSync(p, t); renameSync(p, p); }\n',
    "src/c.ts": 'import { mkdirSync, renameSync, writeFileSync } from "node:fs";\nexport function saveC(p: string, t: string) { mkdirSync(p); writeFileSync(p, t); renameSync(p, p); }\n',
    // Noise that MUST NOT surface: pure JSON.parse + JSON.stringify, useEffect + setTimeout, UI kits, node:worker_threads::Worker double-count.
    "src/noise1.tsx": 'import { useEffect, useState } from "react";\nimport { LemonButton } from "@posthog/lemon-ui";\nexport function N1() { const [x] = useState(0); useEffect(() => { setTimeout(() => {}, 10); }, []); return JSON.parse(JSON.stringify({ x, LemonButton })); }\n',
    "src/noise2.tsx": 'import { useEffect, useState } from "react";\nimport { LemonButton } from "@posthog/lemon-ui";\nexport function N2() { const [x] = useState(0); useEffect(() => { setTimeout(() => {}, 10); }, []); return JSON.parse(JSON.stringify({ x, LemonButton })); }\n',
    "src/noise3.tsx": 'import { useEffect, useState } from "react";\nimport { LemonButton } from "@posthog/lemon-ui";\nexport function N3() { const [x] = useState(0); useEffect(() => { setTimeout(() => {}, 10); }, []); return JSON.parse(JSON.stringify({ x, LemonButton })); }\n',
    "src/w1.ts": 'import { Worker } from "node:worker_threads";\nexport function start1() { return new Worker("./x.js"); }\n',
    "src/w2.ts": 'import { Worker } from "node:worker_threads";\nexport function start2() { return new Worker("./x.js"); }\n',
    "src/w3.ts": 'import { Worker } from "node:worker_threads";\nexport function start3() { return new Worker("./x.js"); }\n',
    // Real frontend boundary: useEffect + document.cookie across 3 files.
    "src/nav.tsx": 'import { useEffect } from "react";\nexport function Nav() { useEffect(() => { void document.cookie; }, []); }\n',
    "src/app.tsx": 'import { useEffect } from "react";\nexport function App() { useEffect(() => { void document.cookie; }, []); }\n',
    "src/blog.tsx": 'import { useEffect } from "react";\nexport function Blog() { useEffect(() => { void document.cookie; }, []); }\n',
  };

  // Pad totalProdFiles to 40 so rare primitives exceed the 3.2-bit rarity floor (4/40 = 3.32 bits).
  const fns = Object.entries(files).flatMap(([file, text]) => {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    return extractEffectFunctions(ts as unknown as typeof TS, sf, file);
  });
  const callers = new Map<string, number>([["src/shared/atomic.ts::writeAtomically", 4]]);
  const motifs = effectMotifsOf(fns, callers, 40);

  const atomic = motifs.find((m) => m.primitives.includes("node:fs::renameSync"));
  assert.ok(atomic !== undefined, "atomic write motif surfaced");
  assert.equal(atomic.files, 4);
  assert.equal(atomic.rawFiles, 3);
  assert.equal(atomic.wrappers[0]?.name, "writeAtomically");
  assert.equal(atomic.wrappers[0]?.callers, 4);

  const cookie = motifs.find((m) => m.primitives.includes("global::document.cookie"));
  assert.ok(cookie !== undefined, "frontend useEffect + document.cookie surfaced");
  assert.equal(cookie.files, 3);

  assert.equal(motifs.some((m) => m.primitives.includes("global::JSON.parse")), false, "pure JSON.parse+JSON.stringify excluded");
  assert.equal(motifs.some((m) => m.primitives.includes("global::new Worker")), false, "imported node:worker_threads::Worker never double-counted as global::new Worker");
  assert.equal(motifs.some((m) => m.primitives.some((p) => p.includes("lemon-ui") || p.includes("useState"))), false, "UI kits and React state excluded");

  // Clustering never snowballs chained overlapping primitives into a >6-primitive mega-bucket.
  const chainPrims = [
    "node:fs/promises::open",
    "node:fs/promises::readFile",
    "node:fs/promises::writeFile",
    "node:fs/promises::rename",
    "node:fs/promises::unlink",
    "node:fs/promises::mkdir",
    "node:fs/promises::rm",
    "node:fs/promises::stat",
    "node:os::tmpdir",
  ];
  const chainFns = Array.from({ length: 24 }, (_, idx) => {
    const start = Math.floor(idx / 3);
    const slice = chainPrims.slice(start, Math.min(chainPrims.length, start + 3));
    return { file: `src/chain/f${idx}.ts`, fn: `fn${idx}`, line: 1, exported: false, primitives: slice };
  });
  const chainMotifs = effectMotifsOf(chainFns, new Map(), 200);
  assert.ok(chainMotifs.length > 0);
  assert.ok(chainMotifs.every((m) => m.primitives.length <= 6), `no motif snowballs past 6 primitives (saw ${Math.max(...chainMotifs.map((m) => m.primitives.length))})`);

  // Domain predicates (is*, has*) are never suggested as reusable wrappers, and subsumed 2-prim subsets are deduplicated.
  const predFns = [
    { file: "src/shared/check.ts", fn: "isProjectTree", line: 1, exported: true, primitives: ["node:fs::mkdirSync", "node:fs::renameSync", "node:fs::writeFileSync"] },
    { file: "src/x1.ts", fn: "save1", line: 1, exported: false, primitives: ["node:fs::mkdirSync", "node:fs::renameSync", "node:fs::writeFileSync"] },
    { file: "src/x2.ts", fn: "save2", line: 1, exported: false, primitives: ["node:fs::mkdirSync", "node:fs::renameSync", "node:fs::writeFileSync"] },
    { file: "src/x3.ts", fn: "save3", line: 1, exported: false, primitives: ["node:fs::mkdirSync", "node:fs::renameSync"] },
  ];
  const predMotifs = effectMotifsOf(predFns, new Map([["src/shared/check.ts::isProjectTree", 5]]), 50);
  assert.equal(predMotifs.length, 1, "subsumed 2-primitive subset is deduplicated against its 3-primitive cluster");
  assert.deepEqual(predMotifs[0]!.wrappers, [], "boolean predicate isProjectTree is not suggested as an I/O wrapper");

  // Unnamed inline lists already repeated across 2+ production files in the same package trigger clean advisory guidance on a 3rd file;
  // bare scalar literals and motifs remain off-loop (Scope / query mirrors) and never emit decide/defect mandates.
  const adviceDir = mkdtempSync(join(tmpdir(), "coherence-unnamed-list-advice-"));
  try {
    recordAdviceIndex(adviceDir, {
      version: ADVICE_VERSION,
      commit: "bbb",
      at: new Date().toISOString(),
      importExtension: true,
      testFolders: [],
      quiet: [],
      packageDirs: ["packages/web"],
      constants: [],
      lists: [{ name: "inline list (line 10)", file: "src/a.ts", line: 10, exported: false, members: ["public", "unlisted", "private"], copies: ["src/b.ts"], copyLines: { "src/b.ts": 24 }, unnamed: true }],
      rules: [],
      parsers: [],
    });
    const unnamedLoaded = loadAdvice(adviceDir)!;
    const inlineAdvice = adviceFor(unnamedLoaded, "src/c.ts", 'export const vis = ["public", "unlisted", "private"];\n');
    assert.equal(inlineAdvice.length, 1, "unnamed inline list fires on a 3rd same-package file");
    assert.equal(inlineAdvice[0]!.cls, "list");
    assert.match(inlineAdvice[0]!.text, /already repeated inline in src\/a\.ts:10, src\/b\.ts:24\. Extract one named export instead of adding another inline copy\./);
    assert.doesNotMatch(inlineAdvice[0]!.text, /decide|defect|differs on purpose/);
    assert.equal(adviceFor(unnamedLoaded, "src/b.ts", 'export const vis = ["public", "unlisted", "private"];\n').length, 0, "known inline site is not re-advised");
    assert.equal(adviceFor(unnamedLoaded, "packages/web/c.ts", 'export const vis = ["public", "unlisted", "private"];\n').length, 0, "another package stays quiet");

    // Ordinary files using common bare literals or stdlib I/O motifs stay quiet.
    assert.equal(adviceFor(unnamedLoaded, "src/ordinary1.ts", 'import { join } from "node:path";\nexport const pkg = (r: string) => join(r, "package.json");\n').length, 0);
    assert.equal(adviceFor(unnamedLoaded, "src/ordinary2.ts", 'import { appendFileSync, mkdirSync } from "node:fs";\nexport function log(p: string, r: unknown) { mkdirSync(p); appendFileSync(p, JSON.stringify(r)); }\n').length, 0);
    assert.equal(adviceFor(unnamedLoaded, "src/ordinary3.ts", 'import { spawnSync } from "node:child_process";\nexport function run() { return JSON.stringify(spawnSync("git", ["status"])); }\n').length, 0);
  } finally {
    rmSync(adviceDir, { recursive: true, force: true });
  }
});

test("unfinished migration progress, stacked chains/forks, orient summary, and near-finished write nudge", () => {
  const baseArrow = {
    language: "ts",
    sameSymbol: true,
    files: 5,
    commits: ["abc1234", "def5678"],
    directionality: 1,
    netDelta: -5,
    scope: "src",
    liveSource: true,
    liveTarget: true,
  };
  const rawArrows = [
    { ...baseArrow, from: "src/old::fetchData", to: "src/mid::fetchData", targetFile: "src/mid.ts" },
    { ...baseArrow, from: "src/mid::fetchData", to: "src/new::fetchData", targetFile: "src/new.ts" },
    { ...baseArrow, from: "src/old::fetchData", to: "src/alt::fetchData", files: 3, targetFile: "src/alt.ts" },
    { ...baseArrow, from: "src/done::oldFn", to: "src/new::oldFn", targetFile: "src/new.ts" },
  ];
  const texts = new Map<string, string>([
    ["src/old.ts", "export function fetchData() {}\n"],
    // Wrapper importing old must NOT be counted as an unfinished caller of old -> mid.
    ["src/mid.ts", 'import { fetchData } from "./old.ts";\nexport { fetchData };\n'],
    ["src/new.ts", "export function fetchData() {}\n"],
    ["src/a.ts", 'import { fetchData } from "./old.ts";\nexport const a = fetchData;\n'],
    ["src/b.ts", 'import { fetchData } from "./old.ts";\nexport const b = fetchData;\n'],
    ["src/c.ts", 'import { fetchData } from "./mid.ts";\nexport const c = fetchData;\n'],
    // Test file and out-of-scope file must not count.
    ["src/a.test.ts", 'import { fetchData } from "./old.ts";\n'],
    ["other/x.ts", 'import { fetchData } from "./old.ts";\n'],
  ]);

  const annotated = annotateMigrationProgress(rawArrows, texts);
  assert.equal(annotated[0]!.remaining, 2, "old -> mid counts src/a.ts and src/b.ts, excluding wrapper src/mid.ts, tests, and out-of-scope files");
  assert.deepEqual(annotated[0]!.remainingFiles, ["src/a.ts", "src/b.ts"]);
  assert.equal(annotated[1]!.remaining, 1, "mid -> new counts src/c.ts");
  assert.deepEqual(annotated[1]!.remainingFiles, ["src/c.ts"]);
  assert.equal(annotated[3]!.remaining, 0, "completed migration has remaining=0");
  assert.equal(annotated[3]!.remainingFiles, undefined);

  const stacked = detectStackedMigrations(annotated);
  assert.ok(stacked.some((s) => s.kind === "chain" && s.pivot === "src/mid::fetchData"), "detects A ==> B ==> C active chain");
  assert.ok(stacked.some((s) => s.kind === "fork" && s.pivot === "src/old::fetchData"), "detects A ==> B vs A ==> C active fork");

  const fakeReading = {
    rev: "HEAD",
    commit: "1234567890",
    ms: 1,
    phases: {},
    sets: 0,
    read: 6,
    unread: {},
    groups: [],
    restatements: [],
    held: 0,
    excluded: [],
    testNamed: [],
    declared: [],
    rules: "r",
    migrations: annotated,
    stackedMigrations: stacked,
    motifs: [],
  };
  const pText = paradigmsText(fakeReading);
  assert.match(pText, /Stacked active migrations \(2\)/);
  assert.match(pText, /\[chain scope=src\] src\/old::fetchData  ==>  src\/mid::fetchData \(2 left\)  ==>  src\/new::fetchData \(1 left\)/);
  assert.match(pText, /\[fork scope=src\] src\/old::fetchData \(2 left\)/);
  assert.match(pText, /remaining \(2\): src\/a\.ts, src\/b\.ts/);

  const orient = orientMirrorText(
    { version: 2, commit: "1234567890", at: "2026-12-04T00:00:00Z", ms: 1, sets: 0, read: 6, unread: {}, groups: 0, surfaced: [], alarms: [] },
    "coherence",
    {
      version: 2,
      commit: "1234567890",
      at: "2026-12-04T00:00:00Z",
      ms: 1,
      rules: "r",
      read: 6,
      unread: {},
      counts: { unheld: 0, held: 0, testNamed: 0, excluded: 0, excludedBy: [], declared: 0, unnamed: 0, drifted: 0 },
      restatements: [],
      testNamed: [],
      excluded: [],
      declared: [],
      migrations: annotated,
      stackedMigrations: stacked,
      motifs: [],
      rawMotifFiles: 0,
      alarms: [],
    },
  );
  assert.match(orient, /4 migration arrows \(3 unfinished, 3 callers left, 2 stacked\)/);

  // Near-finished nudge: migrating into a superseded chain middle (`old -> mid` while `mid -> new` exists)
  // emits ONLY the migration warning toward `new` (never nudging to finish moving into `mid`),
  // while migrating toward a terminal target with 1..5 callers left emits the near-finished nudge.
  const dir = mkdtempSync(join(tmpdir(), "coherence-mig-nudge-"));
  try {
    recordAdviceIndex(dir, {
      version: ADVICE_VERSION,
      commit: "1234567",
      at: new Date().toISOString(),
      importExtension: true,
      testFolders: [],
      quiet: [],
      constants: [],
      lists: [],
      rules: [],
      parsers: [],
      migrations: [annotated[0]!, annotated[1]!],
    });
    const stackedLoaded = loadAdvice(dir)!;
    const midStep = adviceFor(
      stackedLoaded,
      "src/a.ts",
      'import { fetchData } from "./mid.ts";\nexport const a = fetchData;\n',
      'import { fetchData } from "./old.ts";\nexport const a = fetchData;\n',
    );
    assert.equal(midStep.length, 1, "stacked middle target steers to final target without nudging to finish migrating to middle");
    assert.match(midStep[0]!.text, /Migration: `src\/mid::fetchData` was migrated to `src\/new::fetchData`/);

    // Terminal migration (`old -> mid` alone, with 2 remaining): migrating src/a.ts leaves 1 file (src/b.ts) -> nudges cleanly.
    recordAdviceIndex(dir, {
      version: ADVICE_VERSION,
      commit: "1234568",
      at: new Date().toISOString(),
      importExtension: true,
      testFolders: [],
      quiet: [],
      constants: [],
      lists: [],
      rules: [],
      parsers: [],
      migrations: [annotated[0]!],
    });
    const terminalLoaded = loadAdvice(dir)!;
    const nudge = adviceFor(
      terminalLoaded,
      "src/a.ts",
      'import { fetchData } from "./mid.ts";\nexport const a = fetchData;\n',
      'import { fetchData } from "./old.ts";\nexport const a = fetchData;\n',
    );
    assert.equal(nudge.length, 1, "emits near-finished nudge when 1..5 callers remain on a terminal migration");
    assert.match(nudge[0]!.text, /Migration nearly complete:.*leaves only 1 other file under src \(src\/b\.ts\)/);

    // Migrating the LAST remaining caller (remaining=1 -> remainingAfter=0) stays silent.
    const last = adviceFor(
      stackedLoaded,
      "src/c.ts",
      'import { fetchData } from "./new.ts";\nexport const c = fetchData;\n',
      'import { fetchData } from "./mid.ts";\nexport const c = fetchData;\n',
    );
    assert.equal(last.length, 0, "last caller migration stays silent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unfinished migration progress excludes same-folder barrel and local-facade siblings while keeping cross-folder callers", () => {
  const baseArrow = {
    language: "ts",
    sameSymbol: true,
    files: 4,
    commits: ["aaa1111"],
    directionality: 1,
    netDelta: -4,
    scope: "src",
    liveSource: true,
    liveTarget: true,
  };
  const arrows = [
    // Barrel promotion: external callers moved from src/journal/store to src/journal (index.ts).
    { ...baseArrow, from: "src/journal/store::loadJournal", to: "src/journal::loadJournal", targetFile: "src/journal/index.ts" },
    // Local facade: external callers moved from src/economy/source to src/adapters/source,
    // and src/economy/source.ts genuinely re-exports ../adapters/source.ts.
    { ...baseArrow, from: "src/economy/source::importsOf", to: "src/adapters/source::importsOf", targetFile: "src/adapters/source.ts" },
    // Non-facade cross-folder move: src/legacy/old.ts does NOT re-export src/modern/old.ts,
    // so a same-folder sibling src/legacy/sibling.ts MUST still count as an unfinished caller.
    { ...baseArrow, from: "src/legacy/old::fn", to: "src/modern/old::fn", targetFile: "src/modern/old.ts" },
  ];
  const texts = new Map<string, string>([
    ["src/journal/store.ts", "export function loadJournal() {}\n"],
    ["src/journal/index.ts", 'export { loadJournal } from "./store.ts";\n'],
    // Sibling inside src/journal importing ./store.ts MUST NOT be counted (importing ./index.ts would cycle).
    ["src/journal/verbs.ts", 'import { loadJournal } from "./store.ts";\nexport const v = loadJournal;\n'],
    // Cross-folder caller importing ../journal/store.ts MUST be counted.
    ["src/lexicon/work.ts", 'import { loadJournal } from "../journal/store.ts";\nexport const w = loadJournal;\n'],
    ["src/adapters/source.ts", "export function importsOf() {}\n"],
    ["src/economy/source.ts", 'export { importsOf } from "../adapters/source.ts";\n'],
    // Sibling inside src/economy importing verified local facade ./source.ts is excluded.
    ["src/economy/closure.ts", 'import { importsOf } from "./source.ts";\nexport const c = importsOf;\n'],
    // Cross-folder caller importing ../economy/source.ts MUST be counted.
    ["src/spec/check.ts", 'import { importsOf } from "../economy/source.ts";\nexport const s = importsOf;\n'],
    // Non-facade module + same-folder sibling caller MUST still be counted!
    ["src/legacy/old.ts", "export function fn() { return 1; }\n"],
    ["src/modern/old.ts", "export function fn() { return 2; }\n"],
    ["src/legacy/sibling.ts", 'import { fn } from "./old.ts";\nexport const x = fn();\n'],
  ]);

  const annotated = annotateMigrationProgress(arrows, texts);
  assert.equal(annotated[0]!.remaining, 1, "barrel promotion skips sibling src/journal/verbs.ts and keeps cross-folder src/lexicon/work.ts");
  assert.deepEqual(annotated[0]!.remainingFiles, ["src/lexicon/work.ts"]);
  assert.equal(annotated[1]!.remaining, 1, "verified local facade skips sibling src/economy/closure.ts and keeps cross-folder src/spec/check.ts");
  assert.deepEqual(annotated[1]!.remainingFiles, ["src/spec/check.ts"]);
  assert.equal(annotated[2]!.remaining, 1, "non-facade module still counts same-folder sibling src/legacy/sibling.ts as unfinished");
  assert.deepEqual(annotated[2]!.remainingFiles, ["src/legacy/sibling.ts"]);

  // Namespace re-export (`export * as ns from`) is recognized as a delegating facade shim via language plugin `extractReExports`.
  const nsFiles = new Map<string, string>([
    ["src/legacy/ns-facade.ts", 'export * as modernNs from "../modern/ns-target.ts";\n'],
    ["src/legacy/sibling.ts", 'import { modernNs } from "./ns-facade.ts";\nexport const n = modernNs;\n'],
  ]);
  const nsArrow = {
    from: "src/legacy/ns-facade::modernNs",
    to: "src/modern/ns-target::modernNs",
    language: "ts",
    sameSymbol: true,
    files: 4,
    commits: ["eee5555"],
    directionality: 1,
    netDelta: -4,
    scope: "src",
    liveSource: true,
    liveTarget: true,
  };
  const [nsAnnotated] = annotateMigrationProgress([nsArrow], nsFiles);
  assert.equal(nsAnnotated!.remaining, 0, "namespace re-export facade (export * as ns from) must skip same-folder sibling");

  // Partial Edit snippet that adds the new import without removing the old import elsewhere in the file
  // must NOT falsely trigger the near-finished migration nudge when projected postEditText still imports `from`.
  const dir = mkdtempSync(join(tmpdir(), "coherence-partial-nudge-"));
  try {
    recordAdviceIndex(dir, {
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
      migrations: [{ ...annotated[2]!, remaining: 2, remainingFiles: ["src/legacy/sibling.ts", "src/other.ts"] }],
    });
    const loaded = loadAdvice(dir)!;
    const existing = 'import { fn } from "./old.ts";\nexport const a = fn();\n';
    const partialAdd = 'import { fn as newFn } from "../modern/old.ts";\n';
    const projectedStillHasOld = `${existing}${partialAdd}`;
    assert.equal(adviceFor(loaded, "src/legacy/sibling.ts", partialAdd, existing, undefined, projectedStillHasOld).length, 0, "adding new import while old import remains must not fire near-finished nudge");
    assert.equal(adviceFor(loaded, "src/legacy/sibling.ts", partialAdd, existing, undefined, null).length, 0, "unprojectable partial edit must not fire near-finished nudge");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
