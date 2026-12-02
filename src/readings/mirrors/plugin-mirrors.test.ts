/**
 * Pluggable Mirrors (pluginApi 5):
 *   1. Language-agnostic Mirrors extraction and hook-fast write-time advice
 *      through bundled language plugins (Python, Rust, opt-in Go) and a
 *      custom third-party language plugin.
 *   2. Wrapping (`extends: "mirrors"`), replacing (`provides: { mirrors: true }`),
 *      ejecting (`coherence plugin eject mirrors`), checking (`plugin check`),
 *      and refusing two conflicting Mirrors providers.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { readEnforcementConfig } from "../../enforcement/config.ts";
import { runHook } from "../../lifecycle/hook.ts";
import { checkPlugin } from "../../plugins/check.ts";
import { ejectPlugin, PACKAGE_SPECIFIER } from "../../plugins/eject.ts";
import { mirrorsCommand } from "./cli.ts";
import { readMirrors } from "./mirrors.ts";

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

test("bundled Python plugin feeds Mirrors readings (restatements, universes, motifs) and hook-fast Python write-time advice", async () => {
  const fillers: Record<string, string> = {};
  for (let i = 1; i <= 26; i++) fillers[`app/pad_${i}.py`] = `PAD_${i} = ${i}\n`;
  const root = gitRepo({
    ...fillers,
    "coherence.config.json": JSON.stringify({ language: "python" }) + "\n",
    "app/kinds.py": [
      "from enum import StrEnum",
      "from typing import Literal",
      "",
      'ZQ_LINE_EXT = ".zqpyjsonl"',
      'ZQ_STAGES = ["zqalpha", "zqbeta", "zqgamma", "zqdelta"]',
      "",
      "class ZqChannel(StrEnum):",
      '    EMAIL = "zq_chan_email"',
      '    WEBHOOK = "zq_chan_webhook"',
      '    SLACK = "zq_chan_slack"',
      "",
      'ZqPlan = Literal["zq_plan_free", "zq_plan_pro", "zq_plan_enterprise"]',
      "",
      "ZQ_HANDLERS = {",
      '    "zq_act_open": 1,',
      '    "zq_act_close": 2,',
      '    "zq_act_archive": 3,',
      "}",
      "",
    ].join("\n"),
    "app/use.py": [
      'COPY_STAGES = ["zqalpha", "zqbeta", "zqgamma"]',
      'EXT = ".zqpyjsonl"',
      "",
    ].join("\n"),
    "app/io_one.py": "import os\nimport tempfile\nimport shutil\ndef write_one(p, d):\n    fd = tempfile.NamedTemporaryFile(delete=False)\n    os.fsync(fd.fileno())\n    shutil.move(fd.name, p)\n",
    "app/io_two.py": "import os\nimport tempfile\nimport shutil\ndef write_two(p, d):\n    fd = tempfile.NamedTemporaryFile(delete=False)\n    os.fsync(fd.fileno())\n    shutil.move(fd.name, p)\n",
    "app/io_three.py": "import os\nimport tempfile\nimport shutil\ndef write_three(p, d):\n    fd = tempfile.NamedTemporaryFile(delete=False)\n    os.fsync(fd.fileno())\n    shutil.move(fd.name, p)\n",
  });

  const io = { out: (): void => {}, err: (): void => {} };
  assert.equal(await mirrorsCommand(root, [], io), 0);
  const reading = await readMirrors(root, { history: false });
  assert.equal(reading.read, 31, "all 31 .py files are parsed by the bundled Python plugin");
  assert.deepEqual(reading.unread, {}, "no .py files left unread");

  const drift = reading.restatements.find((r) => r.kind === "drift");
  assert.ok(drift !== undefined, "detects drifted Python list across files");
  assert.deepEqual(drift.odd, { member: "zqdelta", lacks: "app/use.py:1" });
  const constant = reading.restatements.find((r) => r.kind === "constant" && r.value === ".zqpyjsonl");
  assert.ok(constant !== undefined, "detects restated Python named constant");
  assert.ok((reading.motifs?.length ?? 0) >= 1, "detects repeated Python stdlib side-effect motif");
  assert.ok(reading.motifs!.some((m) => m.primitives.includes("py:tempfile::NamedTemporaryFile") && m.primitives.includes("py:shutil::move")));

  // Hook-fast Python write-time advice: named list, named constant, StrEnum universe, Literal universe, dict registry universe.
  const listAdv = await preToolUse(root, "py-s1", "app/new_list.py", 'MINE = ["zqalpha", "zqbeta", "zqgamma", "zqdelta"]\n');
  assert.equal(listAdv.exit, 0);
  assert.match(listAdv.context, /`ZQ_STAGES` in app\/kinds\.py:5\. Reuse it: from app\.kinds import ZQ_STAGES/);

  const constAdv = await preToolUse(root, "py-s2", "app/new_const.py", 'SUFFIX = ".zqpyjsonl"\n');
  assert.match(constAdv.context, /`ZQ_LINE_EXT` in app\/kinds\.py:4\. Reuse it: from app\.kinds import ZQ_LINE_EXT/);

  const enumAdv = await preToolUse(root, "py-s3", "app/new_enum.py", 'CHANS = ["zq_chan_email", "zq_chan_webhook", "zq_chan_slack"]\n');
  assert.match(enumAdv.context, /Hand list:.*`class ZqChannel` in app\/kinds\.py:7.*\[e\.value for e in ZqChannel\]/);

  const litAdv = await preToolUse(root, "py-s4", "app/new_lit.py", 'PLANS = ["zq_plan_free", "zq_plan_pro", "zq_plan_enterprise"]\n');
  assert.match(litAdv.context, /Hand list:.*`ZqPlan` in app\/kinds\.py:12.*typing\.get_args\(ZqPlan\)/);

  const dictAdv = await preToolUse(root, "py-s5", "app/new_dict.py", 'ACTS = ["zq_act_open", "zq_act_close", "zq_act_archive"]\n');
  assert.match(dictAdv.context, /Hand list:.*keys of `ZQ_HANDLERS` in app\/kinds\.py:14.*list\(ZQ_HANDLERS\.keys\(\)\)/);
});

test("bundled Rust plugin and opt-in bundled Go plugin feed Mirrors readings and write-time advice", async () => {
  const rustFillers: Record<string, string> = {};
  for (let i = 1; i <= 26; i++) rustFillers[`src/pad_${i}.rs`] = `pub const PAD_${i}: usize = ${i};\n`;
  const rustRoot = gitRepo({
    ...rustFillers,
    "coherence.config.json": JSON.stringify({ language: "rust" }) + "\n",
    "src/kinds.rs": [
      'pub const ZQ_TOKEN: &str = "zq-rust-shared-token";',
      'pub const ZQ_MODES: &[&str] = &["zqfast", "zqbalanced", "zqstrict"];',
      "",
    ].join("\n"),
    "src/use.rs": [
      'const COPY_MODES: &[&str] = &["zqfast", "zqbalanced", "zqstrict"];',
      'pub fn tok() -> &\'static str { "zq-rust-shared-token" }',
      "",
    ].join("\n"),
    "src/io1.rs": "pub fn f1() { let _ = std::fs::write(\"a\", \"b\"); let _ = std::process::Command::new(\"x\"); }\n",
    "src/io2.rs": "pub fn f2() { let _ = std::fs::write(\"a\", \"b\"); let _ = std::process::Command::new(\"x\"); }\n",
    "src/io3.rs": "pub fn f3() { let _ = std::fs::write(\"a\", \"b\"); let _ = std::process::Command::new(\"x\"); }\n",
  });
  const io = { out: (): void => {}, err: (): void => {} };
  assert.equal(await mirrorsCommand(rustRoot, [], io), 0);
  const rustReading = await readMirrors(rustRoot, { history: false });
  assert.equal(rustReading.read, 31);
  assert.ok(rustReading.restatements.some((r) => r.kind === "copy" && r.members?.includes("zqfast")));
  assert.ok(rustReading.restatements.some((r) => r.kind === "constant" && r.value === "zq-rust-shared-token"));
  assert.ok(rustReading.motifs!.some((m) => m.primitives.includes("rs:std::fs::write") && m.primitives.includes("rs:std::process::Command::new")));
  const rustAdv = await preToolUse(rustRoot, "rs-s1", "src/extra.rs", 'const M: &[&str] = &["zqfast", "zqbalanced", "zqstrict"];\n');
  assert.match(rustAdv.context, /`ZQ_MODES` in src\/kinds\.rs:2\. Reuse it: use crate::kinds::ZQ_MODES;/);

  const goRoot = gitRepo({
    "coherence.config.json": JSON.stringify({ language: "go", plugins: { go: "bundled" } }) + "\n",
    "pkg/kinds/kinds.go": [
      "package kinds",
      'const ZqGoToken = "zq-go-shared-token"',
      'var ZqRoles = []string{"zqadmin", "zqeditor", "zqviewer"}',
      "var ZqRegistry = map[string]int{",
      '\t"zq_reg_one": 1,',
      '\t"zq_reg_two": 2,',
      '\t"zq_reg_three": 3,',
      "}",
      "",
    ].join("\n"),
    "pkg/use/use.go": [
      "package use",
      'var CopyRoles = []string{"zqadmin", "zqeditor", "zqviewer"}',
      'func Tok() string { return "zq-go-shared-token" }',
      "",
    ].join("\n"),
  });
  assert.equal(await mirrorsCommand(goRoot, [], io), 0);
  const goReading = await readMirrors(goRoot, { history: false });
  assert.equal(goReading.read, 2);
  assert.ok(goReading.restatements.some((r) => r.kind === "copy" && r.members?.includes("zqadmin")));
  assert.ok(goReading.restatements.some((r) => r.kind === "constant" && r.value === "zq-go-shared-token"));
  const goAdv = await preToolUse(goRoot, "go-s1", "pkg/extra/extra.go", 'package extra\nvar R = []string{"zq_reg_one", "zq_reg_two", "zq_reg_three"}\n');
  assert.match(goAdv.context, /Hand list:.*keys of `ZqRegistry` in pkg\/kinds\/kinds\.go:4/);
});

test("a custom third-party language plugin supplies syntax.mirrors and syntax.mirrorsAdvice for a brand-new language", async () => {
  const root = gitRepo({
    "coherence.config.json": JSON.stringify({ language: "zz", plugins: { zz: "./plugins/zz" } }) + "\n",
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
      "      const m = /^list\\s+(\\w+)\\s*=\\s*\\[(.+)\\]$/.exec(line);",
      "      if (m) {",
      "        const members = [...m[2].matchAll(/\"([^\"]+)\"/g)].map((q) => q[1]);",
      "        sets.push({ line: i + 1, name: m[1], form: 'array', members, origin: `${file}:${i + 1}`, checked: false, topLevel: true, exported: true, usedAsSet: true });",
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
    "src/a.zz": 'list ZQ_VERBS = ["zqcreate", "zqupdate", "zqdelete"]\n',
    "src/b.zz": 'list ZQ_OTHER = ["zqcreate", "zqupdate", "zqdelete"]\n',
  });

  const io = { out: (): void => {}, err: (): void => {} };
  assert.equal(await mirrorsCommand(root, [], io), 0);
  const reading = await readMirrors(root, { history: false });
  assert.ok(reading.read >= 2, "both .zz files are read by the custom language plugin");
  assert.ok(reading.restatements.some((r) => r.kind === "copy" && r.members?.includes("zqcreate")));

  const adv = await preToolUse(root, "zz-s1", "src/c.zz", 'list ZQ_THIRD = ["zqcreate", "zqupdate", "zqdelete"]\n');
  assert.match(adv.context, /`ZQ_VERBS` in src\/a\.zz:1.*Reuse it: import ZQ_VERBS from src\/a\.zz/);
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
  const ejected = ejectPlugin(ejectRoot, "mirrors");
  assert.equal(ejected.folder, "./coherence-plugins/mirrors");
  const ejectedIndex = readFileSync(join(ejectRoot, "coherence-plugins", "mirrors", "index.ts"), "utf8");
  assert.match(ejectedIndex, new RegExp(`from "${PACKAGE_SPECIFIER}"`), "ejected mirrors imports from @posthog/coherence/plugin");

  const bundledCheck = await checkPlugin(process.cwd(), "mirrors");
  assert.deepEqual(bundledCheck.duties.map((d) => [d.name, d.verdict]), [["mirrors", "pass"]], JSON.stringify(bundledCheck.duties));
  const ejectedCheck = await checkPlugin(ejectRoot, "./coherence-plugins/mirrors");
  assert.deepEqual(ejectedCheck.duties.map((d) => [d.name, d.verdict]), [["mirrors", "pass"]], JSON.stringify(ejectedCheck.duties));

  // Edit the ejected copy to completely replace advice with a custom message and verify it runs end-to-end:
  writeFileSync(
    join(ejectRoot, "coherence-plugins", "mirrors", "index.ts"),
    [
      `import { defaultMirrorsProvider } from "${PACKAGE_SPECIFIER}";`,
      "export default {",
      "  mirrors: () => {",
      "    const base = defaultMirrorsProvider();",
      "    return {",
      "      read: async (root, opts) => ({ ...(await base.read(root, opts)), sets: 999 }),",
      '      advise: () => [{ family: "ejected:one", cls: "constant", home: { name: "EJECTED", file: "src/a.ts", line: 1, exported: true }, values: [], text: "From ejected mirrors provider." }],',
      "    };",
      "  },",
      "};",
      "",
    ].join("\n")
  );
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
