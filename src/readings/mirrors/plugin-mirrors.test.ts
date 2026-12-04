/**
 * Pluggable Mirrors (pluginApi 5):
 *   1. Bundled defaults keep Python/Rust/Go out of Mirrors extraction until
 *      measured (leaving Python migration-arrow scanning intact and rejecting
 *      invalid Python module paths like dot-folders or hyphenated scripts).
 *   2. A custom third-party language plugin supplies `syntax.mirrors` and
 *      `syntax.mirrorsAdvice`, cross-language restatements/advice never suggest
 *      same-language compiler ties or imports, and `advice.json` omits `reaches`
 *      while cycle checks still work via `importsOf`.
 *   3. `rulesDigest` hashes active extractor and provider modules so edits or
 *      swaps invalidate `--refresh` and `--base`.
 *   4. `plugin check` enforces the hook-fast import rule on `syntax.mirrorsAdvice`
 *      and `provides: { mirrors: true }` providers, and validates `syntax.mirrors`.
 *   5. Wrapping (`extends: "mirrors"`), replacing (`provides: { mirrors: true }`),
 *      ejecting (`coherence plugin eject mirrors`), and refusing two conflicting
 *      Mirrors providers.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { readEnforcementConfig } from "../../enforcement/config.ts";
import { runHook } from "../../lifecycle/hook.ts";
import { checkPlugin } from "../../plugins/check/check.ts";
import { ejectPlugin, PACKAGE_SPECIFIER } from "../../plugins/sdk/eject.ts";
import { bundledPlugins, syntaxOf } from "../../plugins/languages.ts";
import { ADVICE_CLASSES } from "./advice.ts";
import { mirrorsCommand } from "./cli.ts";
import { formatMigrationImport } from "./import-scan.ts";
import { readMirrors, rulesDigest } from "./mirrors.ts";
import { lastMirrorsScope } from "./recorded.ts";

const roots: string[] = [];

after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function gitRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "coherence-plug-mirrors-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text, "utf8");
  }
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  return root;
}

async function preToolUse(root: string, session: string, file: string, content: string): Promise<{ exit: number; context: string; stdout: string }> {
  const res = await runHook(
    "PreToolUse",
    { session_id: session, cwd: root, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(root, file), content } },
    root,
    { refresh: async () => {}, mirrors: () => {} }
  );
  res.commit?.();
  const parsed = res.stdout.trim() === "" ? {} : (JSON.parse(res.stdout) as { hookSpecificOutput?: { additionalContext?: string } });
  return { exit: res.exit, context: parsed.hookSpecificOutput?.additionalContext ?? "", stdout: res.stdout };
}

describe("mirrors is pluggable by language and provider: custom extractors, cross-language guards, rules digest, hook-fast plugin check, and swappable providers", () => {
test("bundled defaults parse TypeScript alone for Mirrors, leave Python/Rust unread, keep advice.json free of reaches, and guard Python migration paths", async () => {
  // Explicitly hold the bundled languages and advice classes enabled by default so no uncalibrated extractor or advice class can slip in silently.
  const bundled = bundledPlugins();
  const bundledExtractors = bundled.filter((p) => p.manifest.syntax?.mirrors !== undefined).map((p) => p.name).sort();
  const bundledAdvice = bundled.filter((p) => p.manifest.syntax?.mirrorsAdvice !== undefined).map((p) => p.name).sort();
  assert.deepEqual(bundledExtractors, ["typescript"], "only calibrated bundled languages enable syntax.mirrors by default");
  assert.deepEqual(bundledAdvice, ["python", "typescript"], "bundled syntax.mirrorsAdvice plugins match calibrated defaults");
  assert.equal(syntaxOf("python", "mirrorsAdvice")?.migrationsOnly, true, "bundled Python mirrorsAdvice stays migrations-only until calibrated");
  assert.deepEqual([...ADVICE_CLASSES], ["constant", "list", "rule", "parser", "migration", "universe"], "ADVICE_CLASSES matches the calibrated set");

  const root = gitRepo({
    "coherence.config.json": JSON.stringify({ language: ["typescript", "python", "rust"] }) + "\n",
    "src/a.ts": 'import { MID } from "./mid.ts";\nexport const ZQ_HOME = ["zqalpha", "zqbeta", "zqgamma"];\nexport const USED = MID;\n',
    "src/mid.ts": 'import { OTHER } from "./b.ts";\nexport const MID = OTHER;\n',
    "src/b.ts": 'export const OTHER = 1;\n',
    "app/kinds.py": 'ZQ_PY_LIST = ["zqalpha", "zqbeta", "zqgamma"]\n',
    "crates/lib.rs": 'pub const ZQ_RS_LIST: &[&str] = &["zqalpha", "zqbeta", "zqgamma"];\n',
  });

  const io = { out: (): void => {}, err: (): void => {} };
  assert.equal(await mirrorsCommand(root, [], io), 0);
  const reading = await readMirrors(root, { history: false });
  assert.equal(reading.read, 3, "only TypeScript files are parsed by default");
  assert.deepEqual(reading.unread, { ".py": 1, ".rs": 1 }, "Python and Rust stay unread until calibrated");
  assert.equal(reading.advice?.reaches, undefined, "advice.json omits materialized reaches closure");

  // Transitive cycle detection still fires on demand through importsOf (src/a.ts -> src/mid.ts -> src/b.ts).
  const cycleAdv = await preToolUse(root, "cycle-s1", "src/b.ts", 'export const OTHER = 1;\nexport function compute() { return 1; }\nexport function compute2() { return 2; }\nconst COPY = ["zqalpha", "zqbeta", "zqgamma"];\n');
  assert.match(cycleAdv.context, /src\/a\.ts imports src\/b\.ts, so importing back would make a cycle/);

  // Python migration-only advice stays silent on non-migration writes (never fires TS constant/list advice into .py files).
  const pyWrite = await preToolUse(root, "py-quiet-s1", "app/other.py", 'COPY = ["zqalpha", "zqbeta", "zqgamma"]\n');
  assert.equal(pyWrite.context, "", "Python stays silent for non-migration advice");

  // Non-importable Python paths (leading dot folder, hyphenated dir) never format invalid Python `from .agents...` syntax.
  const badPyPath = formatMigrationImport(
    { language: "py", to: ".agents.skills.survey-sdk-audit.scripts.repos::KNOWN_REPOS", targetFile: ".agents/skills/survey-sdk-audit/scripts/repos.py" },
    "app/use.py",
    false
  );
  assert.ok(!badPyPath.startsWith("from .agents"), `must not emit invalid Python relative import: ${badPyPath}`);
  const goodPyPath = formatMigrationImport({ language: "py", to: "app.shared.repos::KNOWN_REPOS", targetFile: "app/shared/repos.py" }, "app/use.py", false);
  assert.equal(goodPyPath, "from app.shared.repos import KNOWN_REPOS");
});

test("a custom language plugin supplies syntax.mirrors and syntax.mirrorsAdvice, cross-language fixes never suggest compiler ties or same-language imports, and rulesDigest tracks plugin edits", async () => {
  const root = gitRepo({
    "coherence.config.json": JSON.stringify({ language: ["typescript", "zz"], plugins: { zz: "./plugins/zz" } }) + "\n",
    "plugins/zz/plugin.json": JSON.stringify({
      name: "zz",
      version: "0.1.0",
      pluginApi: 5,
      provides: { language: "zz" },
      extensions: [".zz"],
      module: "./index.ts",
      syntax: {
        mirrors: "zz-mirrors.ts#ZZ_MIRRORS",
        mirrorsAdvice: "zz-mirrors-advice.ts#ZZ_MIRRORS_ADVICE",
      },
    }),
    "plugins/zz/index.ts": 'export default { adapter: ({ language }) => ({ language, ladder: { top: "reference-choked", because: "stub", rungs: [] }, ready: async () => ({ ok: true }), resolve: async () => ({ ok: false, reason: "stub" }), references: async () => [], visibility: async () => ({ enforced: false, visible: true, evidence: "stub" }), testFilter: (v) => v, refute: async () => ({ seen: false, staged: [], account: "stub" }), forget: async () => {}, close: async () => {} }) };\n',
    "plugins/zz/zz-mirrors.ts": [
      "export const ZZ_MIRRORS = {",
      "  extract({ file, text, isTest }) {",
      "    if (isTest) return { sets: [], values: [], imports: [] };",
      "    const sets = [];",
      "    const identifiers = [...text.matchAll(/\\b[A-Za-z_]\\w*\\b/g)].map((m) => m[0]);",
      "    const strings = [...text.matchAll(/\"([^\"]+)\"/g)].map((m) => m[1]);",
      "    text.split('\\n').forEach((line, i) => {",
      "      const m = /^(priv\\s+)?list\\s+(\\w+)\\s*=\\s*\\[(.+)\\]$/.exec(line);",
      "      if (m) {",
      "        const members = [...m[3].matchAll(/\"([^\"]+)\"/g)].map((q) => q[1]);",
      "        sets.push({ line: i + 1, name: m[2], form: 'array', members, origin: `${file}:${i + 1}`, checked: false, topLevel: true, exported: m[1] === undefined, usedAsSet: true });",
      "      }",
      "    });",
      "    return { sets, values: [], imports: [], identifiers, strings };",
      "  },",
      "};",
      "",
    ].join("\n"),
    "plugins/zz/zz-mirrors-advice.ts": [
      "export const ZZ_MIRRORS_ADVICE = {",
      '  migrationLanguage: "zz",',
      '  migrationPathspecs: ["*.zz"],',
      "  commentLead: /^\\s*--/,",
      "  stripComments: (t) => t.replace(/--[^\\n]*/g, ''),",
      "  extractLists: (code) => [...code.matchAll(/\\[([^\\]]+)\\]/g)].map((m) => ({ raw: m[0], members: [...m[1].matchAll(/\"([^\"]+)\"/g)].map((q) => q[1]), index: m.index ?? 0, asSet: false })),",
      "  extractImports: () => new Set(),",
      "  canonicalFile: (f) => f.replace(/\\.zz$/, ''),",
      '  formatImport: (_f, h) => `import ${h.name} from ${h.file}`,',
      '  formatMigrationImport: (a) => `import ${a.to}`,',
      '  formatUniverseAdvice: (u) => `Derive from ${u.name}`,',
      "  importedNames: () => new Set(),",
      "  definedNames: () => new Set(),",
      "};",
      "",
    ].join("\n"),
    "src/a.zz": 'priv list ZQ_VERBS = ["zqcreate", "zqupdate", "zqdelete"]\nlist ZQ_SUB = ["zqone", "zqtwo", "zqthree"]\n',
    "src/b.zz": 'list ZQ_OTHER = ["zqcreate", "zqupdate", "zqdelete"]\n',
    "src/whole.ts": 'export const ZQ_WHOLE = ["zqone", "zqtwo", "zqthree", "zqfour", "zqfive"];\n',
  });

  const io = { out: (): void => {}, err: (): void => {} };
  assert.equal(await mirrorsCommand(root, [], io), 0);
  const reading = await readMirrors(root, { history: false });
  assert.equal(reading.read, 6, "reads both .zz files, src/whole.ts, and the three plugin .ts files");
  const zzCopy = reading.restatements.find((r) => r.kind === "copy" && r.members?.includes("zqcreate"));
  assert.ok(zzCopy !== undefined, "finds copy across .zz files");
  assert.doesNotMatch(zzCopy.source, /export it in/, "non-TS private home does not use TypeScript export syntax");

  // Cross-language subset (.ts whole vs .zz subset): never says "type ... so the compiler holds it" or suggests importing across languages.
  const crossSubset = reading.restatements.find((r) => r.kind === "subset" && r.members?.includes("zqone"));
  assert.ok(crossSubset !== undefined, "finds cross-language subset");
  assert.doesNotMatch(crossSubset.source, /so the compiler holds it/, "never suggests a cross-language compiler type tie");
  assert.match(crossSubset.source, /test or generated file/, "recommends one source plus a test or generated file");
  assert.match(crossSubset.source, /cannot import from/, "explains why cross-language import is not possible");

  // Same-language write-time advice for private .zz home uses language-neutral phrasing (not TS `export it there as`).
  const zzAdv = await preToolUse(root, "zz-s1", "src/c.zz", 'list ZQ_THIRD = ["zqcreate", "zqupdate", "zqdelete"]\n');
  assert.match(zzAdv.context, /`ZQ_VERBS` in src\/a\.zz:1.*make `ZQ_VERBS` public there first, then import ZQ_VERBS from src\/a\.zz/);
  assert.doesNotMatch(zzAdv.context, /export it there as/);

  // Cross-language write-time advice (.zz file copying .ts list) recommends one source + test/generated file, never a TS import.
  const crossAdv = await preToolUse(root, "zz-s2", "src/d.zz", 'list ZQ_W = ["zqone", "zqtwo", "zqthree", "zqfour", "zqfive"]\n');
  assert.match(crossAdv.context, /Keep one source \(src\/whole\.ts:1\) and hold src\/d\.zz equal to it by a test or generated file/);

  // rulesDigest covers active extractor modules: editing zz-mirrors.ts changes rulesDigest and causes --refresh to re-run.
  const beforeRules = rulesDigest(root);
  assert.equal(lastMirrorsScope(root)?.rules, beforeRules);
  writeFileSync(join(root, "plugins/zz/zz-mirrors.ts"), readFileSync(join(root, "plugins/zz/zz-mirrors.ts"), "utf8") + "\n// extractor rule change\n");
  const afterRules = rulesDigest(root);
  assert.notEqual(afterRules, beforeRules, "editing an active language extractor changes rulesDigest");
  assert.equal(await mirrorsCommand(root, ["--refresh"], io), 0);
  assert.equal(lastMirrorsScope(root)?.rules, afterRules, "--refresh re-reads and records the new rules digest");
});

test("plugin check enforces hook-fast imports on syntax.mirrorsAdvice and mirrors providers, and checks bundled typescript and python slots", async () => {
  // Bundled python's migration-only mirrorsAdvice passes `mirrors slots`.
  const pyCheck = await checkPlugin(process.cwd(), "python");
  const pySlots = pyCheck.duties.find((d) => d.name === "mirrors slots");
  assert.ok(pySlots !== undefined && pySlots.verdict === "pass", JSON.stringify(pyCheck.duties));
  assert.match(pySlots.reason, /migrations only/);

  // A custom language plugin whose mirrorsAdvice statically imports "typescript" fails `mirrors slots`.
  const root = gitRepo({
    "plugins/heavy/plugin.json": JSON.stringify({
      name: "heavy",
      version: "0.1.0",
      pluginApi: 5,
      provides: { language: "heavy" },
      extensions: [".hv"],
      module: "./index.ts",
      syntax: { mirrorsAdvice: "advice.ts#HEAVY_ADVICE" },
    }),
    "plugins/heavy/index.ts": "export default {};\n",
    "plugins/heavy/advice.ts": [
      'import ts from "typescript";',
      "export const HEAVY_ADVICE = {",
      '  migrationLanguage: "hv",',
      '  migrationPathspecs: ["*.hv"],',
      "  migrationsOnly: true,",
      "  commentLead: /^\\s*#/,",
      "  extractImports: () => { void ts; return new Set(); },",
      "  canonicalFile: (f) => f,",
      "  formatMigrationImport: (a) => a.to,",
      "};",
      "",
    ].join("\n"),
    "plugins/heavy-provider/plugin.json": JSON.stringify({
      name: "heavy-provider",
      version: "0.1.0",
      pluginApi: 5,
      provides: { mirrors: true },
      module: "./index.ts",
    }),
    "plugins/heavy-provider/index.ts": [
      'import ts from "typescript";',
      "export default {",
      "  mirrors: ({ base }) => ({",
      "    read: async (r, o) => { void ts; return base.read(r, o); },",
      "    advise: (i) => base.advise(i),",
      "  }),",
      "};",
      "",
    ].join("\n"),
    "plugins/bad-effect/plugin.json": JSON.stringify({
      name: "bad-effect",
      version: "0.1.0",
      pluginApi: 5,
      provides: { language: "badeff" },
      extensions: [".be"],
      module: "./index.ts",
      syntax: { mirrors: "mirrors.ts#BAD_MIRRORS" },
    }),
    "plugins/bad-effect/index.ts": "export default {};\n",
    "plugins/bad-effect/mirrors.ts": [
      "export const BAD_MIRRORS = {",
      '  extract: ({ file }) => ({ sets: [], values: [], imports: [], effects: [{ file, line: 1, name: "wrongField", exported: true, primitives: ["a", "b"] }], parsers: [{ file, line: 1 }], shapes: { Foo: [{ fields: ["a"] }] } }),',
      "};",
      "",
    ].join("\n"),
    "coherence.config.json": JSON.stringify({ language: "badeff", plugins: { "bad-effect": "./plugins/bad-effect" } }) + "\n",
    "src/a.be": "fn one()\n",
  });

  const heavyLang = await checkPlugin(root, "./plugins/heavy");
  const heavyDuty = heavyLang.duties.find((d) => d.name === "mirrors slots");
  assert.ok(heavyDuty !== undefined && heavyDuty.verdict === "fail", JSON.stringify(heavyLang.duties));
  assert.match(heavyDuty.reason, /statically imports heavy parser "typescript"/);

  const heavyProv = await checkPlugin(root, "./plugins/heavy-provider");
  const provDuty = heavyProv.duties.find((d) => d.name === "mirrors");
  assert.ok(provDuty !== undefined && provDuty.verdict === "fail", JSON.stringify(heavyProv.duties));
  assert.match(provDuty.reason, /statically imports heavy parser "typescript"/);

  // Malformed FileMirrorFacts (e.g. `name` instead of `fn` in `effects`, or malformed `parsers`/`shapes`) fails both `plugin check` and `readMirrors` with actionable hints.
  const badEffCheck = await checkPlugin(root, "./plugins/bad-effect");
  const badEffDuty = badEffCheck.duties.find((d) => d.name === "mirrors slots");
  assert.ok(badEffDuty !== undefined && badEffDuty.verdict === "fail", JSON.stringify(badEffCheck.duties));
  assert.match(badEffDuty.reason, /non-empty string `fn` \(found `name`; use `fn`\)/);
  assert.match(badEffDuty.reason, /\.parsers\[0\] must have/);
  assert.match(badEffDuty.reason, /\.shapes\["Foo"\]\[0\] must have/);
  await assert.rejects(() => readMirrors(root, { history: false }), /non-empty string `fn` \(found `name`; use `fn`\)/);
});

test("extends: 'mirrors' wraps base.read and base.advise, eject mirrors copies and checks cleanly, and two mirrors providers are refused", async () => {
  // 1. Wrapping with extends: "mirrors"
  const wrappedRoot = gitRepo({
    "coherence.config.json": JSON.stringify({ language: "typescript", plugins: { custom: "./plugins/custom" } }) + "\n",
    "plugins/custom/plugin.json": JSON.stringify({ name: "custom", version: "0.1.0", pluginApi: 5, extends: "mirrors", module: "./index.ts" }),
    "plugins/custom/index.ts": [
      "export default {",
      "  mirrors: ({ base }) => ({",
      "    read: async (root, options) => {",
      "      const reading = await base.read(root, options);",
      '      return { ...reading, restatements: reading.restatements.filter((r) => r.value !== "zq-filtered-constant") };',
      "    },",
      "    advise: (input) => {",
      "      const baseAdvice = base.advise(input);",
      "      return [",
      "        ...baseAdvice,",
      '        ...(input.text.includes("ZQ_CUSTOM_TRIGGER") ? [{ family: "custom:trigger", cls: "constant", home: { name: "CUSTOM_HOME", file: "src/a.ts", line: 1, exported: true }, values: ["ZQ_CUSTOM_TRIGGER"], text: "Custom policy: replace ZQ_CUSTOM_TRIGGER with helper()." }] : []),',
      "      ];",
      "    },",
      "  }),",
      "};",
      "",
    ].join("\n"),
    "src/a.ts": 'export const FILTERED = "zq-filtered-constant";\nexport const KEPT = "zq-kept-constant";\n',
    "src/b.ts": 'export const F2 = "zq-filtered-constant";\nexport const K2 = "zq-kept-constant";\n',
  });

  const io = { out: (): void => {}, err: (): void => {} };
  assert.equal(await mirrorsCommand(wrappedRoot, [], io), 0);
  const wrapped = await readMirrors(wrappedRoot, { history: false });
  assert.ok(!wrapped.restatements.some((r) => r.value === "zq-filtered-constant"), "wrapper filtered out the constant from read()");
  assert.ok(wrapped.restatements.some((r) => r.value === "zq-kept-constant"), "wrapper preserved other restatements");

  const customAdv = await preToolUse(wrappedRoot, "wrap-s1", "src/c.ts", 'export const x = "ZQ_CUSTOM_TRIGGER";\n');
  assert.match(customAdv.context, /Custom policy: replace ZQ_CUSTOM_TRIGGER with helper\(\)\./);
  // Once-per-session deduping still applies around custom advise():
  const secondAdv = await preToolUse(wrappedRoot, "wrap-s1", "src/d.ts", 'export const y = "ZQ_CUSTOM_TRIGGER";\n');
  assert.equal(secondAdv.context, "", "custom advice family is still deduped once per session");

  // 2. Ejecting bundled `mirrors` plugin and running `plugin check` on both bundled and ejected copy
  const ejectRoot = gitRepo({
    "coherence.config.json": JSON.stringify({ language: "typescript" }, null, 2) + "\n",
    "src/a.ts": 'export const ZQ_EJECT = ["zqone", "zqtwo", "zqthree"];\n',
    "src/b.ts": 'export const ZQ_EJECT_COPY = ["zqone", "zqtwo", "zqthree"];\n',
  });
  const baseDigest = rulesDigest(ejectRoot);
  const ejected = ejectPlugin(ejectRoot, "mirrors");
  assert.equal(ejected.folder, "./coherence-plugins/mirrors");
  const ejectedIndex = readFileSync(join(ejectRoot, "coherence-plugins", "mirrors", "index.ts"), "utf8");
  assert.match(ejectedIndex, new RegExp(`from "${PACKAGE_SPECIFIER}"`), "ejected mirrors imports types from @posthog/coherence/plugin");

  const bundledCheck = await checkPlugin(process.cwd(), "mirrors");
  assert.deepEqual(bundledCheck.duties.map((d) => [d.name, d.verdict]), [["mirrors", "pass"]], JSON.stringify(bundledCheck.duties));
  const ejectedCheck = await checkPlugin(ejectRoot, "./coherence-plugins/mirrors");
  assert.deepEqual(ejectedCheck.duties.map((d) => [d.name, d.verdict]), [["mirrors", "pass"]], JSON.stringify(ejectedCheck.duties));

  // Edit the ejected copy to completely replace advice with a custom message and verify it runs end-to-end and changes rulesDigest:
  writeFileSync(
    join(ejectRoot, "coherence-plugins", "mirrors", "index.ts"),
    [
      `import type { MirrorsContext } from "${PACKAGE_SPECIFIER}";`,
      "export default {",
      "  mirrors: ({ base }: MirrorsContext) => ({",
      "    read: async (root: string, opts?: Record<string, unknown>) => ({ ...(await base!.read(root, opts)), sets: 999 }),",
      '    advise: () => [{ family: "ejected:one", cls: "constant" as const, home: { name: "EJECTED", file: "src/a.ts", line: 1, exported: true }, values: [], text: "From ejected mirrors provider." }],',
      "  }),",
      "};",
      "",
    ].join("\n")
  );
  assert.notEqual(rulesDigest(ejectRoot), baseDigest, "editing ejected mirrors provider changes rulesDigest");
  assert.equal(await mirrorsCommand(ejectRoot, [], io), 0);
  const replaced = await readMirrors(ejectRoot, { history: false });
  assert.equal(replaced.sets, 999, "ejected replacement mirrors provider owns read()");
  const replacedAdv = await preToolUse(ejectRoot, "ej-s1", "src/c.ts", "export const z = 1;\n");
  assert.equal(replacedAdv.context, "From ejected mirrors provider.", "ejected replacement mirrors provider owns advise()");

  // 3. Two plugins both providing mirrors are refused by name
  const conflictRoot = gitRepo({
    "coherence.config.json": JSON.stringify({ plugins: { m1: "./plugins/m1", m2: "./plugins/m2" } }) + "\n",
    "plugins/m1/plugin.json": JSON.stringify({ name: "m1", version: "0.1.0", pluginApi: 5, provides: { mirrors: true }, module: "./index.ts" }),
    "plugins/m1/index.ts": "export default {};\n",
    "plugins/m2/plugin.json": JSON.stringify({ name: "m2", version: "0.1.0", pluginApi: 5, provides: { mirrors: true }, module: "./index.ts" }),
    "plugins/m2/index.ts": "export default {};\n",
  });
  assert.throws(() => readEnforcementConfig(conflictRoot), /plugins m1 and m2 both provide mirrors; keep one/);
});
});
