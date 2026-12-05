import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boundariesCommand } from "./economy/boundaries.ts";
import { runCommand } from "./enforcement/cli.ts";
import { journalVerbs } from "./journal/cli.ts";
import {
  DEFAULT_CONTRIBUTORS,
  boundariesContributor,
  createHookRunner,
  lexiconCheckContributor,
  mirrorsAdviceContributor,
  runHook,
  specAtEditContributor,
  type HookContributor,
} from "./lifecycle/contributors.ts";
import { recordAdviceIndex, type AdviceIndex } from "./readings/mirrors/advice.ts";
import { mirrorsAdviceCommand } from "./readings/mirrors/advice-cli.ts";
import { queryCommand } from "./readings/query/cli.ts";
import { recordReading, structureFingerprint } from "./readings/scope/gaps.ts";
import { startParsers } from "./plugins/syntax-trees.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(SRC_DIR, "..");
const scratches: string[] = [];

after(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

function scratch(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `coherence-recomp-${label}-`));
  scratches.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(root: string, ...args: string[]): string {
  const res = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stderr}`);
  return res.stdout;
}

function captureIo(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      cwd,
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    },
    out,
    err,
  };
}

function ensureBuiltDist(): void {
  const sentinel = join(REPO_DIR, "dist", "lifecycle", "contributors.d.ts");
  const inputs = [
    join(REPO_DIR, "package.json"),
    join(REPO_DIR, "tsconfig.exports.json"),
    join(REPO_DIR, "src", "build.ts"),
    join(REPO_DIR, "src", "structure", "entrance-coverage.ts"),
    join(REPO_DIR, "src", "structure", "types.ts"),
    join(REPO_DIR, "src", "plugins", "sdk", "api.ts"),
    join(REPO_DIR, "src", "economy", "boundaries.ts"),
    join(REPO_DIR, "src", "readings", "mirrors", "index.ts"),
  ];
  const fresh =
    existsSync(sentinel) &&
    inputs.every((f) => !existsSync(f) || statSync(sentinel).mtimeMs >= statSync(f).mtimeMs);
  if (fresh) return;
  const built = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(REPO_DIR, "src", "build.ts")], {
    cwd: REPO_DIR,
    encoding: "utf8",
  });
  assert.equal(built.status, 0, `build.ts failed:\n${built.stdout}\n${built.stderr}`);
}

/** Collect every relative specifier from a `.d.ts` file (import/export from and inline `import("...")`). */
function dtsRelativeSpecifiers(text: string): string[] {
  const out: string[] = [];
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  for (const m of stripped.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
    out.push(m[1]!);
  }
  return out;
}

test("every package subpath export ships matching built .js and .d.ts with valid relative specifiers and browser-pure declarations", async () => {
  ensureBuiltDist();

  const pkg = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")) as {
    exports: Record<string, string | { types?: string; default?: string }>;
  };
  const tsconfigExports = JSON.parse(readFileSync(join(REPO_DIR, "tsconfig.exports.json"), "utf8")) as {
    include: string[];
  };
  const includedSet = new Set(tsconfigExports.include);

  const objectExports = Object.entries(pkg.exports).filter(
    (entry): entry is [string, { types?: string; default?: string }] => typeof entry[1] === "object" && entry[1] !== null,
  );
  assert.ok(objectExports.length >= 9, `expected at least 9 subpath exports, got ${objectExports.length}`);

  const visitedDts = new Set<string>();
  const checkDtsClosure = (dtsPath: string): void => {
    const resolved = resolve(dtsPath);
    if (visitedDts.has(resolved)) return;
    visitedDts.add(resolved);
    assert.ok(existsSync(resolved), `missing declaration file ${relative(REPO_DIR, resolved)}`);
    const content = readFileSync(resolved, "utf8");
    for (const spec of dtsRelativeSpecifiers(content)) {
      assert.ok(!spec.endsWith(".ts"), `unrewritten .ts specifier "${spec}" in ${relative(REPO_DIR, resolved)}`);
      assert.ok(spec.endsWith(".js"), `relative specifier "${spec}" in ${relative(REPO_DIR, resolved)} must end in .js`);
      const targetJs = resolve(dirname(resolved), spec);
      const targetDts = targetJs.replace(/\.js$/, ".d.ts");
      assert.ok(existsSync(targetJs), `broken .js target "${spec}" from ${relative(REPO_DIR, resolved)}`);
      assert.ok(existsSync(targetDts), `broken .d.ts target "${spec}" from ${relative(REPO_DIR, resolved)}`);
      checkDtsClosure(targetDts);
    }
  };

  const expectedSymbols: Record<string, string[]> = {
    "./plugin": ["PLUGIN_API", "readMirrors", "adviceFor"],
    "./records": ["loadRuns", "loadWork", "readEnforcementConfig"],
    "./records/pure": ["POINTING_KINDS", "latestByEnforcement"],
    "./lexicon": ["loadLexicon", "renderCompact", "lastNamed"],
    "./structure": ["undeclaredNow", "readComponentInterfaces"],
    "./structure/pure": ["coverageOf", "languagesRead"],
    "./mirrors": ["readMirrors", "adviseFile", "loadAdvice", "sessionAdvice"],
    "./boundaries": ["analyzeBoundaries", "checkBoundaryWrites", "boundariesCommand"],
    "./hooks": ["createHookRunner", "runHook", "boundariesContributor", "mirrorsAdviceContributor", "lexiconCheckContributor", "specAtEditContributor", "DEFAULT_CONTRIBUTORS"],
  };

  for (const [subpath, target] of objectExports) {
    assert.ok(typeof target.default === "string" && target.default.startsWith("./dist/") && target.default.endsWith(".js"), `${subpath} default must point to ./dist/*.js`);
    assert.ok(typeof target.types === "string" && target.types.startsWith("./dist/") && target.types.endsWith(".d.ts"), `${subpath} types must point to ./dist/*.d.ts`);
    const jsPath = resolve(REPO_DIR, target.default);
    const dtsPath = resolve(REPO_DIR, target.types);
    assert.ok(existsSync(jsPath), `missing built JS for ${subpath}: ${target.default}`);
    assert.ok(existsSync(dtsPath), `missing built .d.ts for ${subpath}: ${target.types}`);

    const srcEntry = target.default.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
    assert.ok(includedSet.has(srcEntry), `tsconfig.exports.json must include ${srcEntry} for export ${subpath}`);

    checkDtsClosure(dtsPath);

    const mod = (await import(pathToFileURL(jsPath).href)) as Record<string, unknown>;
    for (const sym of expectedSymbols[subpath] ?? []) {
      assert.ok(sym in mod, `built export ${subpath} (${target.default}) must export ${sym}`);
    }
  }

  // Pure subpaths must carry zero node:* imports across BOTH compiled .js AND emitted .d.ts closures.
  const pureSubpaths = [
    ["./dist/records/pure.js", "./dist/records/pure.d.ts"],
    ["./dist/structure/pure.js", "./dist/structure/pure.d.ts"],
  ] as const;
  for (const [pureJs, pureDts] of pureSubpaths) {
    const checkNoNode = (entry: string, ext: ".js" | ".d.ts"): void => {
      const seen = new Set<string>();
      const walk = (file: string): void => {
        const full = resolve(file);
        if (seen.has(full)) return;
        seen.add(full);
        const code = readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
        for (const m of code.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)["']([^"']+)["']/g)) {
          const spec = m[1]!;
          assert.ok(!spec.startsWith("node:"), `pure export ${entry} reaches "${spec}" via ${relative(REPO_DIR, full)}`);
          if (spec.startsWith(".")) {
            const target = resolve(dirname(full), spec);
            walk(ext === ".d.ts" ? target.replace(/\.js$/, ".d.ts") : target);
          }
        }
      };
      walk(resolve(REPO_DIR, entry));
    };
    checkNoNode(pureJs, ".js");
    checkNoNode(pureDts, ".d.ts");
  }

  // Typecheck the published pure declaration surfaces with zero @types/node (`types: []`) to confirm browser purity.
  const checkDir = scratch("pure-dts");
  const relFromCheck = (distRel: string): string => relative(checkDir, join(REPO_DIR, distRel)).replace(/\\/g, "/");
  write(
    checkDir,
    "consumer.ts",
    [
      `import type { EnforcementVerdict, RunRecord } from ${JSON.stringify(relFromCheck("dist/records/pure.js"))};`,
      `import type { EntranceCoverage, InterfaceReading } from ${JSON.stringify(relFromCheck("dist/structure/pure.js"))};`,
      "export type Check = [EnforcementVerdict, RunRecord, EntranceCoverage, InterfaceReading];",
    ].join("\n"),
  );
  write(
    checkDir,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: ["ES2023", "DOM"],
        types: [],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["consumer.ts"],
    }),
  );
  const tscBin = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const pureTsc = spawnSync(process.execPath, [tscBin, "-p", join(checkDir, "tsconfig.json")], {
    cwd: checkDir,
    encoding: "utf8",
  });
  assert.equal(pureTsc.status, 0, `browser-pure .d.ts typecheck failed (types: []):\n${pureTsc.stdout}\n${pureTsc.stderr}`);

  // SDK export parity invariant: every non-CLI runtime export on `@posthog/coherence/mirrors` and `@posthog/coherence/boundaries`
  // must also be exported on `@posthog/coherence/plugin` so third-party plugins can wrap, augment, or replace new features
  // without ever reaching into core internal paths.
  const CLI_ONLY_EXPORTS = new Set(["MIRRORS_USAGE", "BOUNDARIES_USAGE", "boundariesCommand"]);
  const pluginSdk = (await import(pathToFileURL(resolve(REPO_DIR, "dist/plugins/sdk/api.js")).href)) as Record<string, unknown>;
  for (const [label, distRel] of [
    ["@posthog/coherence/mirrors", "dist/readings/mirrors/index.js"],
    ["@posthog/coherence/boundaries", "dist/economy/boundaries.js"],
  ] as const) {
    const engineMod = (await import(pathToFileURL(resolve(REPO_DIR, distRel)).href)) as Record<string, unknown>;
    const missing = Object.keys(engineMod)
      .filter((sym) => sym !== "default" && !CLI_ONLY_EXPORTS.has(sym) && !(sym in pluginSdk))
      .sort();
    assert.deepEqual(
      missing,
      [],
      `${label} exports symbol(s) missing from @posthog/coherence/plugin (src/plugins/sdk/api.ts): ${missing.join(", ")} — export them on src/plugins/sdk/api.ts so third-party plugins can use them`,
    );
  }
});

test("createHookRunner runs only its registered contributors, isolates a throwing contributor from a refusal, and reports git failures instead of a clean tree", async () => {
  const root = scratch("hooks");
  write(root, "coherence.config.json", JSON.stringify({ language: "typescript", lexicon: "docs/lexicon.json" }));
  write(
    root,
    "docs/lexicon.json",
    JSON.stringify({
      project: "recomp",
      version: 1,
      concepts: [
        {
          name: "widget",
          definition: "A unit of work.",
          aliases: [],
        },
      ],
      rejected: [{ concept: "gadget", because: "use widget instead" }],
    }),
  );
  write(
    root,
    "App.spec.md",
    [
      "# App",
      "",
      "Test app.",
      "layer: high",
      "",
      "## layers",
      "- low: shared base",
      "- high -> low: top layer",
      "",
    ].join("\n"),
  );
  write(root, "src/low/Low.spec.md", "# Low\n\nBase layer.\nlayer: low\nexposes: index.ts\n");
  write(root, "src/low/index.ts", 'export const API_TOKEN_HEADER = "X-Coherence-Test-Token";\nexport const low = 1;\n');
  write(root, "src/low/internal.ts", "export const secret = 42;\n");
  write(root, "src/high/High.spec.md", "# High\n\nTop layer.\nlayer: high\n");
  write(root, "src/high/app.ts", 'import { low } from "../low/index.ts";\nexport const app = low;\n');

  git(root, "init");
  git(root, "add", ".");
  git(root, "commit", "-m", "init");

  const index: AdviceIndex = {
    version: 2,
    commit: "0000000000000000000000000000000000000000",
    at: "2026-12-04T00:00:00.000Z",
    importExtension: true,
    testFolders: ["test", "tests"],
    constants: [
      {
        value: "X-Coherence-Test-Token",
        name: "API_TOKEN_HEADER",
        file: "src/low/index.ts",
        line: 1,
        exported: true,
        copies: [],
      },
    ],
    lists: [],
    rules: [],
    parsers: [],
    quiet: [],
  };
  recordAdviceIndex(root, index);

  // Compose ONLY boundaries + mirrors advice + a custom contributor (deliberately omitting lexiconCheckContributor!).
  let customCommitted = false;
  const custom: HookContributor = {
    id: "custom-marker",
    events: ["PreToolUse"],
    run(ctx) {
      if (ctx.writtenFiles.includes("src/high/app.ts")) {
        return {
          context: "Custom contributor active.",
          commit: () => {
            customCommitted = true;
          },
        };
      }
    },
  };
  const run = createHookRunner([boundariesContributor, mirrorsAdviceContributor, custom]);
  assert.ok(DEFAULT_CONTRIBUTORS.length >= 15, `DEFAULT_CONTRIBUTORS should hold the full built-in lifecycle (${DEFAULT_CONTRIBUTORS.length})`);
  for (const builtin of [boundariesContributor, mirrorsAdviceContributor, lexiconCheckContributor, specAtEditContributor]) {
    assert.ok(DEFAULT_CONTRIBUTORS.includes(builtin), `DEFAULT_CONTRIBUTORS must include ${builtin.id}`);
  }

  // Production runHook (default contributors) and createHookRunner(DEFAULT_CONTRIBUTORS) run the exact same pipeline.
  const prodDefault = await runHook("SubagentStop", { cwd: root, session_id: "sess-parity" }, root);
  const explicitDefault = await createHookRunner(DEFAULT_CONTRIBUTORS)("SubagentStop", { cwd: root, session_id: "sess-parity" }, root);
  assert.equal(prodDefault.exit, explicitDefault.exit);
  assert.equal(prodDefault.stdout, explicitDefault.stdout);
  assert.equal(prodDefault.stderr, explicitDefault.stderr);

  // SessionStart seeds boundary cache & emits layer summary, but NOT full lexicon orient.
  const startRes = await run("SessionStart", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(startRes.exit, 0);
  const startCtx = (JSON.parse(startRes.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.match(startCtx, /Boundaries:/, "boundariesContributor emits layer/surface summary");
  assert.doesNotMatch(startCtx, /Use these names/, "unregistered full orient must not run");

  // PreToolUse with an edit introducing BOTH an internal boundary import AND a restated constant:
  // pin the exact section order against #207 ([advice, boundary] + appended custom last).
  const badEdit = 'import { secret } from "../low/internal.ts";\nexport const h = "X-Coherence-Test-Token";\nexport const v = secret;\n';
  const preRes = await run(
    "PreToolUse",
    { cwd: root, session_id: "sess-1", tool_name: "Write", tool_input: { file_path: join(root, "src/high/app.ts"), content: badEdit } },
    root,
  );
  assert.equal(preRes.exit, 0);
  const preCtx = (JSON.parse(preRes.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.match(preCtx, /Boundary/, "boundariesContributor flags internal import on PreToolUse");
  assert.match(preCtx, /API_TOKEN_HEADER/, "mirrorsAdviceContributor flags restated constant on PreToolUse");
  assert.match(preCtx, /Custom contributor active\./, "custom contributor context merged in order");
  assert.ok(
    preCtx.indexOf("API_TOKEN_HEADER") < preCtx.indexOf("Boundary") && preCtx.indexOf("Boundary") < preCtx.indexOf("Custom contributor active."),
    `PreToolUse section order must match [advice, boundary, custom], got:\n${preCtx}`,
  );
  assert.equal(customCommitted, false, "commit callback must NOT run before stdout write");
  preRes.commit?.();
  assert.equal(customCommitted, true, "commit callback runs once explicitly committed");

  // Production runHook on PreToolUse emits the exact same [advice, boundary] order.
  const prodPre = await runHook(
    "PreToolUse",
    { cwd: root, session_id: "sess-prod-order", tool_name: "Write", tool_input: { file_path: join(root, "src/high/app.ts"), content: badEdit } },
    root,
  );
  assert.equal(prodPre.exit, 0);
  const prodPreCtx = (JSON.parse(prodPre.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.ok(
    prodPreCtx.indexOf("API_TOKEN_HEADER") < prodPreCtx.indexOf("Boundary"),
    `production PreToolUse must emit Mirrors advice before Boundary, got:\n${prodPreCtx}`,
  );

  // Write BOTH a boundary violation AND a rejected lexicon term ("gadget") in prose/comment to disk,
  // and pin Stop/SubagentStop order: Lexicon check must precede Boundaries (matching #207).
  write(root, "src/high/app.ts", `// gadget note\n${badEdit}`);
  const prodStopOrder = await runHook("SubagentStop", { cwd: root, session_id: "sess-stop-order" }, root);
  assert.equal(prodStopOrder.exit, 2);
  assert.ok(
    prodStopOrder.stderr.indexOf("Lexicon check:") >= 0 &&
      prodStopOrder.stderr.indexOf("Boundaries:") > prodStopOrder.stderr.indexOf("Lexicon check:"),
    `SubagentStop must emit Lexicon check before Boundaries, got:\n${prodStopOrder.stderr}`,
  );

  // Restore badEdit (boundary violation only) for focused contributor tests.
  write(root, "src/high/app.ts", badEdit);
  const stopRefuse = await run("SubagentStop", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(stopRefuse.exit, 2, "unbaselined boundary violation refuses SubagentStop with exit 2");
  assert.match(stopRefuse.stderr, /Boundaries:/);

  // Enforcing vs advisory throw semantics at SubagentStop:
  // - An advisory contributor (enforces omitted/false) throwing stays advisory (exit 0) and never refuses a stop.
  // - An enforcing contributor (enforces: true) throwing or timing out fails closed (exit 2) while keeping other contributors running.
  const advisoryCrash: HookContributor = {
    id: "advisory-boom",
    events: ["PreToolUse", "SubagentStop"],
    run() {
      throw new Error("simulated advisory crash");
    },
  };
  const enforcingCrash: HookContributor = {
    id: "enforcing-boom",
    events: ["PreToolUse", "SubagentStop"],
    enforces: true,
    run() {
      throw new Error("simulated enforcing crash");
    },
  };
  const resilientRun = createHookRunner([boundariesContributor, advisoryCrash]);
  const isolatedRes = await resilientRun("SubagentStop", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(isolatedRes.exit, 2, "a throwing contributor must never sink another contributor's SubagentStop refusal");
  assert.match(isolatedRes.stderr, /Boundaries:/);
  assert.match(isolatedRes.stderr, /Hook contributor "advisory-boom" failed: simulated advisory crash/);

  const loneAdvisoryStop = await createHookRunner([advisoryCrash])("SubagentStop", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(loneAdvisoryStop.exit, 0, "a throwing advisory contributor must NOT refuse SubagentStop");
  assert.match(loneAdvisoryStop.stdout, /Hook contributor \\"advisory-boom\\" failed: simulated advisory crash/);

  const loneEnforcingPre = await createHookRunner([enforcingCrash])("PreToolUse", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(loneEnforcingPre.exit, 0, "a throwing contributor on PreToolUse stays advisory");
  const loneEnforcingPreCtx = (JSON.parse(loneEnforcingPre.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.match(loneEnforcingPreCtx, /Hook contributor "enforcing-boom" failed: simulated enforcing crash/);

  const loneEnforcingStop = await createHookRunner([enforcingCrash])("SubagentStop", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(loneEnforcingStop.exit, 2, "a lone throwing enforcing contributor at SubagentStop fails closed so its refusal cannot be lost");
  assert.match(loneEnforcingStop.stderr, /Hook contributor "enforcing-boom" failed: simulated enforcing crash/);

  // Timeout & whole-hook deadline pass an AbortSignal that aborts when elapsed, preventing leaked background work.
  let observedSignal: AbortSignal | undefined;
  const hangingContributor: HookContributor = {
    id: "hang",
    events: ["SubagentStop"],
    enforces: true,
    run(ctx) {
      observedSignal = ctx.signal;
      return new Promise(() => {});
    },
  };
  const trailingRefusal: HookContributor = {
    id: "trailing-refuse",
    events: ["SubagentStop"],
    enforces: true,
    run() {
      return { refuse: "Trailing refusal preserved." };
    },
  };
  const timedOutRes = await createHookRunner([hangingContributor, trailingRefusal])(
    "SubagentStop",
    { cwd: root, session_id: "sess-1" },
    root,
    { contributorTimeoutMs: 40 },
  );
  assert.equal(timedOutRes.exit, 2, "a hanging enforcing contributor times out, fails closed, and still runs later contributors");
  assert.equal(observedSignal?.aborted, true, "ctx.signal must be aborted on timeout so contributors can cancel work");
  assert.match(timedOutRes.stderr, /Hook contributor "hang" failed: timed out after/);
  assert.match(timedOutRes.stderr, /Trailing refusal preserved\./);

  // Whole-hook deadline applies across all contributors rather than giving each a fresh budget.
  let afterDeadlineRan = false;
  const afterDeadline: HookContributor = {
    id: "after-deadline",
    events: ["SubagentStop"],
    run() {
      afterDeadlineRan = true;
    },
  };
  const deadlineRes = await createHookRunner([hangingContributor, afterDeadline])(
    "SubagentStop",
    { cwd: root, session_id: "sess-1" },
    root,
    { deadlineMs: 40 },
  );
  assert.equal(deadlineRes.exit, 2);
  assert.equal(afterDeadlineRan, false, "contributors after an exhausted whole-hook deadline must not start");
  assert.match(deadlineRes.stderr, /hook deadline exceeded \(40ms\)/);

  // Nested project lazy orient: createHookRunner([...DEFAULT_CONTRIBUTORS, custom]) preserves lazy orient on first tool use,
  // while a minimal runner without orient does not inject full orient.
  const nestedHost = scratch("nested-host");
  write(nestedHost, ".claude/settings.json", "{}\n");
  const nestedProj = join(nestedHost, "packages", "sub");
  write(nestedProj, "coherence.config.json", JSON.stringify({ language: "typescript" }));
  write(nestedProj, "Sub.spec.md", "# Sub\n\nNested project.\n");
  write(nestedProj, "src/index.ts", "export const x = 1;\n");
  const nestedWithOrient = await createHookRunner([...DEFAULT_CONTRIBUTORS, custom])(
    "PreToolUse",
    { cwd: nestedProj, session_id: "sess-nested-orient", tool_name: "Read", tool_input: { file_path: join(nestedProj, "src/index.ts") } },
    nestedHost,
  );
  assert.equal(nestedWithOrient.exit, 0);
  assert.match(nestedWithOrient.stdout, /Sub\.spec\.md|session sess-nested-orient|Use these names/, "runner with orient lazily orients nested project");
  const nestedWithoutOrient = await createHookRunner([boundariesContributor])(
    "PreToolUse",
    { cwd: nestedProj, session_id: "sess-nested-min", tool_name: "Read", tool_input: { file_path: join(nestedProj, "src/index.ts") } },
    nestedHost,
  );
  assert.equal(nestedWithoutOrient.exit, 0);
  assert.equal(nestedWithoutOrient.stdout, "", "minimal runner without orient must not inject full orient on nested project");

  const stopActive = await run("SubagentStop", { cwd: root, session_id: "sess-1", stop_hook_active: true }, root);
  assert.equal(stopActive.exit, 0, "stop_hook_active prevents refusal loop");
  assert.match(stopActive.stdout, /systemMessage/);

  // Fix the boundary violation, introduce a rejected lexicon term ("gadget"): because lexiconCheckContributor
  // is NOT registered in `run`, SubagentStop must exit 0 (never refuse on unregistered contributors).
  write(root, "src/high/app.ts", 'import { low } from "../low/index.ts";\nexport const gadget = low;\n');
  const stopNoLexicon = await run("SubagentStop", { cwd: root, session_id: "sess-1" }, root);
  assert.equal(stopNoLexicon.exit, 0, "unregistered lexiconCheckContributor must not run or refuse");
  assert.doesNotMatch(stopNoLexicon.stdout, /REJECTED NAME/);

  // A broken git repository must surface an advisory from boundariesContributor instead of reading as a clean tree.
  const brokenGit = scratch("broken-git");
  write(brokenGit, "coherence.config.json", JSON.stringify({ language: "typescript" }));
  write(brokenGit, ".git", "this is not a gitfile\n");
  const boundariesOnly = createHookRunner([boundariesContributor]);
  const gitFailRes = await boundariesOnly("Stop", { cwd: brokenGit, session_id: "sess-git" }, brokenGit);
  assert.equal(gitFailRes.exit, 0, "git failure is advisory, never a refusal");
  assert.match(gitFailRes.stdout, /Changed files: not known/, "boundariesContributor must report git failure instead of silent clean");
  // Committing the Stop remembers what was said so a second identical Stop stays silent (Stop deduplication).
  gitFailRes.commit?.();
  const gitFailRepeat = await boundariesOnly("Stop", { cwd: brokenGit, session_id: "sess-git" }, brokenGit);
  assert.equal(gitFailRepeat.exit, 0);
  assert.equal(gitFailRepeat.stdout, "", "second identical Stop is deduplicated by unsaid/rememberSaid");
});

test("standalone --json CLI verbs return structured JSON and mirrors advice never loads web-tree-sitter", async () => {
  await startParsers();
  const root = scratch("cli-json");
  write(root, "coherence.config.json", JSON.stringify({ language: "typescript" }));
  write(root, "App.spec.md", "# App\n\nSample.\nlayer: high\n\n## layers\n- low: base\n- high -> low: top\n");
  write(root, "src/low/Low.spec.md", "# Low\n\nBase.\nlayer: low\n");
  write(root, "src/low/consts.ts", 'export const MAGIC_HEADER = "X-Coherence-Magic-Header";\n');
  write(root, "src/high/High.spec.md", "# High\n\nTop.\nlayer: high\n");
  write(root, "src/high/handler.ts", "export function main() { return 1; }\n");
  git(root, "init");
  git(root, "add", ".");
  git(root, "commit", "-m", "init");

  // 1. mirrors advice --json (absent index -> indexPresent: false)
  {
    const { io, out } = captureIo(root);
    const code = await mirrorsAdviceCommand(root, ["--file", "src/high/handler.ts", "--text", 'const x = "X-Coherence-Magic-Header";', "--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { file: string; advice: unknown[]; indexPresent: boolean };
    assert.equal(data.file, "src/high/handler.ts");
    assert.equal(data.indexPresent, false);
    assert.deepEqual(data.advice, []);
  }

  // Seed advice index, then test --text, --stdin, and path confinement.
  recordAdviceIndex(root, {
    version: 2,
    commit: "0000000000000000000000000000000000000000",
    at: "2026-12-04T00:00:00.000Z",
    importExtension: true,
    testFolders: ["test", "tests"],
    constants: [{ value: "X-Coherence-Magic-Header", name: "MAGIC_HEADER", file: "src/low/consts.ts", line: 1, exported: true, copies: [] }],
    lists: [],
    rules: [],
    parsers: [],
    quiet: [],
  });
  {
    const { io, out } = captureIo(root);
    const code = await mirrorsAdviceCommand(root, ["--file", "src/high/handler.ts", "--text", 'const x = "X-Coherence-Magic-Header";', "--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { file: string; advice: { cls: string; home: { name: string } }[]; indexPresent: boolean };
    assert.equal(data.indexPresent, true);
    assert.equal(data.advice.length, 1);
    assert.equal(data.advice[0]!.cls, "constant");
    assert.equal(data.advice[0]!.home.name, "MAGIC_HEADER");
  }
  {
    const { io, out } = captureIo(root);
    const stdin = Readable.from(['const y = "X-Coherence-Magic-Header";\n']);
    const code = await mirrorsAdviceCommand(root, ["--file", "src/high/handler.ts", "--stdin", "--json"], io, stdin);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { indexPresent: boolean; advice: unknown[] };
    assert.equal(data.indexPresent, true);
    assert.equal(data.advice.length, 1);
  }
  {
    const { io } = captureIo(root);
    const code = await mirrorsAdviceCommand(root, ["--file", "../outside.ts", "--text", "x", "--json"], io);
    assert.equal(code, 64, "outside-root --file must be refused");
  }

  // Fresh subprocess proof: `coherence mirrors advice --json` NEVER loads web-tree-sitter or mirrors.ts!
  {
    const probe = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier.includes("web-tree-sitter") || specifier.endsWith("/mirrors.ts") || specifier === "./mirrors.ts") {
            loaded.push(specifier);
          }
          return nextResolve(specifier, context);
        },
      });
      import { Readable } from "node:stream";
      (globalThis)[Symbol.for("coherence.cli.in-process")] = true;
      const { main } = await import(${JSON.stringify(pathToFileURL(join(SRC_DIR, "cli.ts")).href)});
      let stdout = "";
      let stderr = "";
      const code = await main(
        ["mirrors", "advice", "--file", "src/high/handler.ts", "--text", 'const x = "X-Coherence-Magic-Header";', "--json"],
        {
          cwd: ${JSON.stringify(root)},
          env: process.env,
          startedAt: Date.now(),
          stdin: Readable.from([]),
          stdout: { write(s, cb) { stdout += s; cb?.(); return true; } },
          stderr: { write(s, cb) { stderr += s; cb?.(); return true; } },
        },
      );
      console.log(JSON.stringify({ code, loaded, stdout: JSON.parse(stdout), stderr }));
    `;
    const sub = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", probe], {
      cwd: REPO_DIR,
      encoding: "utf8",
      env: { ...process.env, COHERENCE_NO_WARM_UP: "1", COHERENCE_TELEMETRY: "0", COHERENCE_NO_UPDATE_CHECK: "1" },
    });
    assert.equal(sub.status, 0, `subprocess failed:\n${sub.stderr}`);
    const res = JSON.parse(sub.stdout) as { code: number; loaded: string[]; stdout: { indexPresent: boolean; advice: unknown[] } };
    assert.equal(res.code, 0);
    assert.deepEqual(res.loaded, [], "mirrors advice must never load web-tree-sitter or mirrors.ts");
    assert.equal(res.stdout.indexPresent, true);
    assert.equal(res.stdout.advice.length, 1);
  }

  // Top-level `coherence mirrors --json` dispatches through cli.ts cleanly.
  {
    (globalThis as Record<symbol, unknown>)[Symbol.for("coherence.cli.in-process")] = true;
    const { main: cliMain } = await import("./cli.ts");
    let stdout = "";
    let stderr = "";
    const code = await cliMain(["mirrors", "--json"], {
      cwd: root,
      env: process.env,
      startedAt: Date.now(),
      stdin: Readable.from([]),
      stdout: { write(s, cb) { stdout += s; cb?.(); return true; } },
      stderr: { write(s, cb) { stderr += s; cb?.(); return true; } },
    });
    assert.equal(code, 0, stderr);
    const parsed = JSON.parse(stdout) as { commit: string; groups: unknown[] };
    assert.ok(typeof parsed.commit === "string" && parsed.commit.length >= 7);
    assert.ok(Array.isArray(parsed.groups));
  }

  // 2. run --status --json
  {
    const { io, out } = captureIo(root);
    const code = await runCommand(["--status", "--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { latest: Record<string, unknown>; enforcements: unknown[]; latestRun: unknown; defects: number; runs: number; damaged: unknown[] };
    assert.deepEqual(data.latest, {});
    assert.deepEqual(data.enforcements, []);
    assert.equal(data.latestRun, null);
    assert.equal(data.defects, 0);
    assert.equal(data.runs, 0);
  }

  // 3. journal --json
  {
    const { io, out } = captureIo(root);
    const code = journalVerbs.journal!(["--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { records: unknown[]; escalations: unknown[]; damaged: unknown[] };
    assert.ok(Array.isArray(data.records));
    assert.ok(Array.isArray(data.escalations));
    assert.ok(Array.isArray(data.damaged));
  }

  // 4. query gaps --json (absent, then fresh)
  {
    const { io, out } = captureIo(root);
    const code = await queryCommand(["gaps", "--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { status: string; gaps: unknown[]; at: string | null };
    assert.equal(data.status, "absent");
    assert.equal(data.at, null);
    assert.deepEqual(data.gaps, []);
  }
  {
    const fp = structureFingerprint(root);
    recordReading(root, { kind: "read", language: "typescript", declarations: 0, symbols: [], entrances: [], unowned: { files: 0, lines: 0 } }, fp);
    const { io, out } = captureIo(root);
    const code = await queryCommand(["gaps", "--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { status: string; at: string | null; gaps: unknown[] };
    assert.equal(data.status, "fresh");
    assert.ok(typeof data.at === "string");
    assert.deepEqual(data.gaps, []);
  }

  // 5. query undeclared --json
  {
    const { io, out } = captureIo(root);
    const code = await queryCommand(["undeclared", "--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { declared: number; detected: number; covered: number; undeclared: unknown[]; languages: { read: string[] } };
    assert.equal(typeof data.declared, "number");
    assert.equal(typeof data.detected, "number");
    assert.ok(Array.isArray(data.undeclared));
    assert.ok(Array.isArray(data.languages.read));
  }

  // 6. boundaries --json
  {
    const { io, out } = captureIo(root);
    const code = boundariesCommand(["--json"], io);
    assert.equal(code, 0);
    const data = JSON.parse(out.join("\n")) as { components: unknown[]; findings: unknown[]; cycles: unknown[] };
    assert.ok(Array.isArray(data.components));
    assert.deepEqual(data.findings, []);
    assert.deepEqual(data.cycles, []);
  }

  // 7. Invalid tuning config surfaces as structured error in mirrors advice --json (never silent empty).
  {
    const badCfg = scratch("bad-tuning");
    write(badCfg, "coherence.config.json", JSON.stringify({ language: "typescript", restatements: { advice: { off: ["not-a-class"] } } }));
    recordAdviceIndex(badCfg, {
      version: 2,
      commit: "0000000000000000000000000000000000000000",
      at: "2026-12-04T00:00:00.000Z",
      importExtension: true,
      testFolders: ["test", "tests"],
      constants: [],
      lists: [],
      rules: [],
      parsers: [],
      quiet: [],
    });
    const { io, out } = captureIo(badCfg);
    const code = await mirrorsAdviceCommand(badCfg, ["--file", "src/a.ts", "--text", "export const x = 1;", "--json"], io);
    assert.equal(code, 1);
    const data = JSON.parse(out.join("\n")) as { indexPresent: boolean; error?: string };
    assert.equal(data.indexPresent, true);
    assert.match(data.error ?? "", /restatements\.advice\.off/);
  }
});

test("composable hook runner isolates spec snapshots across overlapping calls and enforces deadlines on synchronous contributors", async () => {
  const root = scratch("hook-isolation-deadline");
  write(root, "coherence.config.json", JSON.stringify({ language: "typescript" }));
  write(root, "Root.spec.md", "# Alpha\n\nFirst snapshot.\n\n## invariants\n");

  // 1. Overlapping concurrent calls must keep isolated AsyncLocalStorage spec caches.
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let letFirstContinue!: () => void;
  const firstHold = new Promise<void>((r) => {
    letFirstContinue = r;
  });

  const seenFirst: string[] = [];
  const seenSecond: string[] = [];

  const runnerA = createHookRunner([
    {
      id: "reader-a",
      events: ["PreToolUse"],
      async run(ctx) {
        const before = ctx.model();
        assert.ok(!("error" in before));
        seenFirst.push(before.components[0]!.name);
        releaseFirst();
        await firstHold;
        const after = ctx.model();
        assert.ok(!("error" in after));
        seenFirst.push(after.components[0]!.name);
        return { context: "a-ok" };
      },
    },
  ]);

  const runnerB = createHookRunner([
    {
      id: "reader-b",
      events: ["PreToolUse"],
      run(ctx) {
        const m = ctx.model();
        assert.ok(!("error" in m));
        seenSecond.push(m.components[0]!.name);
        return { context: "b-ok" };
      },
    },
  ]);

  const callA = runnerA("PreToolUse", { cwd: root, session_id: "s-a" }, root);
  await firstEntered;
  // Mutate the spec on disk and run call B concurrently while call A is suspended.
  write(root, "Root.spec.md", "# Beta\n\nSecond snapshot.\n\n## invariants\n");
  const resB = await runnerB("PreToolUse", { cwd: root, session_id: "s-b" }, root);
  letFirstContinue();
  const resA = await callA;

  assert.equal(resA.exit, 0);
  assert.equal(resB.exit, 0);
  assert.deepEqual(seenFirst, ["Alpha", "Alpha"], "call A must keep its own spec snapshot across an overlapping call");
  assert.deepEqual(seenSecond, ["Beta"], "call B must load its own fresh spec snapshot");

  // 2. Synchronous enforcing contributor that overruns deadlineMs fails closed at SubagentStop (exit 2).
  const syncOverrun = createHookRunner([
    {
      id: "sync-enforcer",
      events: ["SubagentStop"],
      enforces: true,
      run() {
        const until = Date.now() + 25;
        while (Date.now() < until) {
          // Busy-wait synchronously past the 10ms deadline.
        }
        return {};
      },
    },
  ]);
  const overrun = await syncOverrun("SubagentStop", { cwd: root, session_id: "s-sync", agent_type: "subagent" }, root, { deadlineMs: 10 });
  assert.equal(overrun.exit, 2, `synchronous enforcing overrun must fail closed: ${overrun.stderr}`);
  assert.match(overrun.stderr, /hook deadline exceeded \(10ms\)/);
});
