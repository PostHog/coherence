import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runHook } from "../../lifecycle/hook.ts";
import { adviceFor, adviceStopText, foldWrites, loadAdvice, recordAdviceIndex, sessionAdvice, withOverlay, type AdviceIndex } from "./advice.ts";
import { mirrorsCommand } from "./cli.ts";
import { readMirrors } from "./mirrors.ts";

/* ------------------------------------------------------------ fixtures */

const HOMES: Record<string, string> = {
  "coherence.config.json": JSON.stringify({ name: "zqadvice" }),
  "src/journal/stores.ts": 'export const LINE_EXTENSION = ".zqjsonl";\nexport const SHARD_SUFFIX = /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/;\nconst STDIO = ["zqpipe", "zqignore", "zqinherit", "zqoverlapped"];\nexport const quiet = (s: string): boolean => STDIO.includes(s);\nimport { pad } from "./util.ts";\nexport const padded = pad;\n',
  "src/journal/util.ts": "export const pad = (s: string): string => s.padStart(8);\n",
  "src/lifecycle/times.ts": 'export interface ZqTime { zqat: string; zqevent: string; zqms: number }\nfunction parseZqTimes(text: string): ZqTime[] {\n  return text.split("\\n").flatMap((line) => {\n    try {\n      const v = JSON.parse(line) as Partial<ZqTime>;\n      return typeof v.zqat === "string" && typeof v.zqevent === "string" && typeof v.zqms === "number" ? [v as ZqTime] : [];\n    } catch {\n      return [];\n    }\n  });\n}\nexport const times = parseZqTimes;\n',
  "src/main.ts": 'import { LINE_EXTENSION, SHARD_SUFFIX, quiet } from "./journal/stores.ts";\nimport { times } from "./lifecycle/times.ts";\nexport const all = [LINE_EXTENSION, SHARD_SUFFIX, quiet, times];\n',
};

/** A project whose homes are kept in an advice index, as a session start's refresh keeps one. */
async function warmed(files: Record<string, string> = {}): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "coherence-advice-"));
  for (const [path, text] of Object.entries({ ...HOMES, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "the homes");
  const io = { out: (): void => {}, err: (): void => {} };
  // A reading of HEAD with the default options is the one kept, with its advice index, as a session's refresh keeps it.
  assert.equal(await mirrorsCommand(root, [], io), 0);
  return root;
}

const SESSION = "advice-session";

async function preToolUse(root: string, tool: string, toolInput: Record<string, unknown> | string): Promise<{ stdout: string; exit: number; context: string }> {
  const result = await runHook("PreToolUse", { session_id: SESSION, cwd: root, hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput }, root, { refresh: async () => {}, mirrors: () => {} });
  result.commit?.();
  const answered = result.stdout.trim() === "" ? {} : (JSON.parse(result.stdout) as { hookSpecificOutput?: { additionalContext?: string } });
  return { stdout: result.stdout, exit: result.exit, context: answered.hookSpecificOutput?.additionalContext ?? "" };
}

const COPY = 'export const SUFFIX = ".zqjsonl";\n';

/** A Write as a session makes it: told before, written, then the hook after it, which folds what the write defines into the session's overlay. */
async function land(root: string, file: string, content: string): Promise<string> {
  const before = await preToolUse(root, "Write", { file_path: join(root, file), content });
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
  const after = await runHook("PostToolUse", { session_id: SESSION, cwd: root, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(root, file), content }, tool_response: {} }, root, { refresh: async () => {}, mirrors: () => {} });
  after.commit?.();
  assert.equal(after.exit, 0);
  assert.doesNotMatch(after.stdout, /permissionDecision|"decision"|"block"|"deny"/, "the hook after a write only adds context");
  return before.context;
}

/* ---------------------------------------------------------- invariants */

test("write-time advice never blocks or denies: on every host's writing tool it exits 0 and adds context, never a decision", async () => {
  const root = await warmed();
  try {
    const inputs: [string, Record<string, unknown> | string][] = [
      ["Write", { file_path: join(root, "src/a/one.ts"), content: COPY }],
      ["Edit", { file_path: join(root, "src/a/two.ts"), old_string: "", new_string: COPY }],
      ["apply_patch", { input: `*** Begin Patch\n*** Add File: src/a/three.ts\n+${COPY.trim()}\n*** End Patch` }],
      ["write_file", { path: join(root, "src/a/four.ts"), content: COPY }],
    ];
    for (const [tool, input] of inputs) {
      rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      const r = await preToolUse(root, tool, input);
      assert.equal(r.exit, 0, tool);
      assert.match(r.context, /Restatement: "\.zqjsonl" is `LINE_EXTENSION` in src\/journal\/stores\.ts:1\. Reuse it: import \{ LINE_EXTENSION \} from "\.\.\/journal\/stores\.ts"\./, tool);
      assert.doesNotMatch(r.stdout, /permissionDecision|"decision"|"block"|"deny"/, `${tool} only adds context`);
    }
    // And through a home this session wrote, folded into its overlay.
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    await land(root, "src/fresh/home.ts", 'export const FRESH = "zq-fresh-home-value";\n');
    const overlay = await preToolUse(root, "Write", { file_path: join(root, "src/fresh/copy.ts"), content: 'export const F = "zq-fresh-home-value";\n' });
    assert.equal(overlay.exit, 0);
    assert.match(overlay.context, /`FRESH` in src\/fresh\/home\.ts:1/);
    assert.doesNotMatch(overlay.stdout, /permissionDecision|"decision"|"block"|"deny"/, "the overlay's advice only adds context");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write-time advice is silent when no advice index is kept, or the kept one cannot be read", async () => {
  const root = await warmed();
  try {
    // A warm process has the index loaded; once the kept index is gone, it says nothing from what it loaded.
    assert.match((await preToolUse(root, "Write", { file_path: join(root, "src/a/zero.ts"), content: COPY })).context, /LINE_EXTENSION/);
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    rmSync(join(root, ".coherence", "mirrors", "advice.json"));
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/a/one.ts"), content: COPY })).context, "", "no index, no word");
    writeFileSync(join(root, ".coherence", "mirrors", "advice.json"), "{ not json");
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/a/two.ts"), content: COPY })).context, "", "an unreadable index says nothing");
    assert.equal(loadAdvice(root), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write-time advice says a family once a session, and nothing more once the session declined it: a second write after being told, or a differs on purpose comment", async () => {
  const root = await warmed();
  try {
    const first = await preToolUse(root, "Write", { file_path: join(root, "src/a/one.ts"), content: COPY });
    assert.match(first.context, /LINE_EXTENSION/);
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/a/two.ts"), content: COPY })).context, "", "told once; the second write declines it");
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/a/three.ts"), content: COPY })).context, "", "and nothing after a decline");
    const declined = await preToolUse(root, "Write", { file_path: join(root, "src/b/x.ts"), content: '// differs on purpose from src/journal/stores.ts:SHARD_SUFFIX: a looser read for the legacy layout\nexport const S = /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/;\n' });
    assert.equal(declined.context, "", "a differs on purpose comment declines its family at once");
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/b/y.ts"), content: "export const T = /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/;\n" })).context, "", "and the family stays quiet");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write-time advice speaks only on four classes: a list with a named list's members, in its order where order is its; an exact copy of a named rule or a === chain matching a named set; a structured scalar equal to a named constant; a parser written twice. Never for a list a member off, a bare word, a class string, a JSX attribute, a story, a fixture, a mock, a home a script runs, a generated file, a test, or content that already imports the home", async () => {
  const root = await warmed({
    "packages/other/package.json": JSON.stringify({ name: "zqother" }),
    "package.json": JSON.stringify({ name: "zqroot", scripts: { check: "node scripts/check.ts" } }),
    "scripts/check.ts": 'export const CHECK_PATH = "zq/checks/pocket.ts";\nconsole.log(CHECK_PATH);\n',
    "mods/zq/answer.ts": 'export const ZQ_MOD_EVENTS = ["ZqModStart", "ZqModTool", "ZqModStop"];\nexport const isMod = (e: string): boolean => ZQ_MOD_EVENTS.includes(e);\n',
    "src/k/ends.ts": 'export const ENDS = new Set(["zqalpha", "zqbeta"]);\n',
    "src/k/facts.ts": 'export const DOCS_URL = "/zq/docs/data-sources";\nexport const ICON = "text-zq-gray-12";\nexport const ZQWORD = "zqrecordings";\nexport const ORDER = ["zqfirst", "zqsecond", "zqthird"];\nexport const sorted = (a: string, b: string): number => ORDER.indexOf(a) - ORDER.indexOf(b);\n',
    "src/k/inline1.ts": 'export const bare1 = (): string => "zq-no-named-home";\nexport const vis1 = (v: string): boolean => ["zqpublic", "zqunlisted", "zqprivate"].includes(v);\n',
    "src/k/inline2.ts": 'export const bare2 = (): string => "zq-no-named-home";\nexport const vis2 = (v: string): boolean => ["zqpublic", "zqunlisted", "zqprivate"].includes(v);\n',
    "src/k/shared1.ts": 'const ZQ_LABELS = { zqred: "R", zqblue: "B", zqgreen: "G" };\nexport const zqLabel = (k: keyof typeof ZQ_LABELS): string => ZQ_LABELS[k];\n',
    "src/k/shared2.ts": 'const ZQ_ALL_LABELS = { zqred: "R", zqblue: "B", zqgreen: "G", zqgold: "O" };\nexport const zqAllLabel = (k: keyof typeof ZQ_ALL_LABELS): string => ZQ_ALL_LABELS[k];\n',
    "src/k/namedcopy1.ts": 'const ZQ_MODES = ["zqfast", "zqslow", "zqauto"];\nexport const firstMode = ZQ_MODES[0];\n',
    "src/k/namedcopy2.ts": 'export const hasMode = (m: string): boolean => ["zqfast", "zqslow", "zqauto"].includes(m);\n',
    "src/k/regexcopy1.ts": 'const ZQ_EXT = /\\.(?:zqone|zqtwo|zqthree)$/;\nexport const isExt1 = (s: string): boolean => ZQ_EXT.test(s);\n',
    "src/k/regexcopy2.ts": 'export const isExt2 = (s: string): boolean => /\\.(?:zqone|zqtwo|zqthree)$/.test(s);\n',
  });
  try {
    const say = async (file: string, content: string): Promise<string> => {
      rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      return (await preToolUse(root, "Write", { file_path: join(root, file), content })).context;
    };
    // 1. A list with a named list's members: told; one member off, never; an array in another order than an ordered list, never, though as a Set it is the same set.
    assert.match(await say("src/a/list.ts", 'export const MY = ["zqpipe", "zqignore", "zqinherit", "zqoverlapped"];\n'), /this list is `STDIO` in src\/journal\/stores\.ts:3\. Reuse it: export it there as `STDIO` first, then import \{ STDIO \} from "\.\.\/journal\/stores\.ts"\./);
    assert.equal(await say("src/a/short.ts", 'export const MY = ["zqpipe", "zqignore", "zqinherit"];\n'), "", "a list one member off is the reading's");
    assert.equal(await say("src/a/order.ts", 'export const NAV = ["zqsecond", "zqfirst", "zqthird"];\n'), "", "an array in another order is another ordering");
    assert.match(await say("src/a/set.ts", 'export const S = new Set(["zqsecond", "zqfirst", "zqthird"]);\n'), /this list is `ORDER` in src\/k\/facts\.ts:4/, "as a set, the order is not its");
    assert.match(await say("src/a/unnamed-list.ts", 'export const vis = ["zqpublic", "zqunlisted", "zqprivate"];\n'), /already repeated inline in src\/k\/inline1\.ts:2, src\/k\/inline2\.ts:2\. Extract one named export/, "an unnamed inline list already repeated across 2+ same-package files is advised with line numbers");
    assert.equal(await say("src/a/shared-only.ts", 'export const colors = ["zqred", "zqblue", "zqgreen"];\n'), "", "members only shared between two larger named lists never become an unnamed-list home");
    assert.match(await say("src/a/named-copy.ts", 'export const modes = ["zqfast", "zqslow", "zqauto"];\n'), /this list is `ZQ_MODES` in src\/k\/namedcopy1\.ts:1\. Reuse it: export it there as `ZQ_MODES` first, then import \{ ZQ_MODES \}/, "a copy with a named top-level list routes through the named-list path");
    assert.equal(await say("src/a/regex-alt.ts", 'export const exts = ["zqone", "zqtwo", "zqthree"];\n'), "", "a regex alternation copy never becomes an unnamed-list home");
    // 2. An exact copy of a named regular expression, or a === chain matching a named set; one that accepts more, never.
    assert.match(await say("src/a/rule.ts", "export const isShard = (n: string): boolean => /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/.test(n);\n"), /this pattern is `SHARD_SUFFIX` in src\/journal\/stores\.ts:2/);
    const chain = await say("src/a/chain.ts", 'export const isLog = (n: string): boolean => n.endsWith(".zqjsonl") || n.endsWith(".zqjsonseq");\n');
    assert.match(chain, /`LINE_EXTENSION`/, "the chain's own constant is named");
    assert.doesNotMatch(chain, /SHARD_SUFFIX/, "a chain that accepts more than the rule is no copy of it");
    assert.match(await say("src/a/ends.ts", 'export const isEnd = (n: string): boolean => n === "zqalpha" || n === "zqbeta";\n'), /accepts what `ENDS` in src\/k\/ends\.ts:1 accepts/);
    assert.equal(await say("src/a/ends2.ts", 'export const isEnd = (n: string): boolean => n === "zqalpha" || n === "zqbeta" || n === "zqgamma";\n'), "", "a chain that accepts more than a named set is another rule");
    // 3. A structured scalar: told; a bare word, a class string, a JSX attribute, a story, a fixture, a mock, a home a script runs: never.
    assert.match(await say("src/a/url.ts", 'export const fetchDocs = (): string => "/zq/docs/data-sources";\n'), /"\/zq\/docs\/data-sources" is `DOCS_URL` in src\/k\/facts\.ts:1/);
    for (const [file, content, why] of [
      ["src/a/word.ts", 'export const KEY = "zqrecordings";\n', "a bare word"],
      ["src/a/icon.tsx", 'export const Icon = (): unknown => <span className="text-zq-gray-12" />;\n', "a class string"],
      ["src/a/cls.ts", 'export const cls = (on: boolean): string => clsx("text-zq-gray-12", on && "x");\n', "a class string built by clsx"],
      ["src/a/icon2.tsx", 'export const Icon2 = (on: boolean): unknown => <span className={on ? "text-zq-gray-12" : "x"} />;\n', "a class string inside a className expression"],
      ["src/a/link.tsx", 'export const Docs = (): unknown => <a href="/zq/docs/data-sources">docs</a>;\n', "a JSX attribute"],
      ["src/a/Docs.stories.tsx", 'export const url = "/zq/docs/data-sources";\n', "a story"],
      ["src/a/__fixtures__/docs.ts", 'export const url = "/zq/docs/data-sources";\n', "a fixture"],
      ["src/a/__mocks__/docs.ts", 'export const url = "/zq/docs/data-sources";\n', "a mock"],
      ["src/a/pocket.ts", 'export const guide = "zq/checks/pocket.ts";\n', "a home in a script a package script runs"],
    ] as const) assert.equal(await say(file, content), "", why);
    // 4. A parser written twice: told; one that checks fewer of the fields, never.
    assert.match(await say("src/a/parse.ts", 'import type { ZqTime } from "../lifecycle/times.ts";\nexport function readZq(text: string): ZqTime[] {\n  return text.split("\\n").flatMap((l) => { const t = JSON.parse(l) as Partial<ZqTime>; return typeof t.zqat === "string" && typeof t.zqevent === "string" && typeof t.zqms === "number" ? [t as ZqTime] : []; });\n}\n'), /parses ZqTime with the same zqat, zqevent, zqms checks as `parseZqTimes` in src\/lifecycle\/times\.ts:2\. Reuse it: export it there as `parseZqTimes` first, then import \{ parseZqTimes \}/);
    assert.equal(await say("src/a/parse2.ts", 'import type { ZqTime } from "../lifecycle/times.ts";\nexport function readOne(text: string): ZqTime | undefined {\n  const t = JSON.parse(text) as Partial<ZqTime>;\n  return typeof t.zqat === "string" ? (t as ZqTime) : undefined;\n}\n'), "", "a parser checking fewer fields");
    assert.match(await say("src/journal/util.ts", `export const pad = (s: string): string => s.padStart(8);\n${COPY}`), /Keep it here: src\/journal\/stores\.ts already imports src\/journal\/util\.ts, so name it here, export it, and have src\/journal\/stores\.ts import it in place of its own `LINE_EXTENSION`\./, "a home whose file imports the copy's stands on it: the fact stays with the copy, and the home imports it");
    for (const [file, content, why] of [
      ["src/a/bare.ts", 'export const x = (): string => "zq-no-named-home";\n', "a bare literal with no named home"],
      ["src/a/prose.ts", 'export const m = "the .zqjsonl shard went missing";\n', "prose that holds a word of a home"],
      ["src/a/http.ts", 'export const h = "WWW-Authenticate";\n', "another party's value"],
      ["src/a/client.gen.ts", COPY, "a generated file"],
      ["src/a/one.test.ts", COPY, "a test"],
      ["src/a/imports.ts", `import { LINE_EXTENSION } from "../journal/stores.ts";\n${COPY}`, "content that already imports the home"],
      ["src/a/commented.ts", '// rotated shards end in ".zqjsonl"\n/* see ".zqjsonl" and ["zqpipe", "zqignore", "zqinherit"] */\nexport const n = 1;\n', "strings in comments"],
      ["packages/other/src/copy.ts", COPY, "a file in another package of the repository"],
    ] as const) assert.equal(await say(file, content), "", why);

    // A home in a mod, copied in the project's source: the core keeps the fact, and the mod's copy is held by a test.
    assert.match(await say("src/a/events.ts", 'const E = ["ZqModStart", "ZqModTool", "ZqModStop"];\nexport const isE = (e: string): boolean => E.includes(e);\n'), /`ZQ_MOD_EVENTS` in mods\/zq\/answer\.ts:1\. Keep it in the core: name it in src\/a\/events\.ts, and hold mods\/zq\/answer\.ts's `ZQ_MOD_EVENTS` equal to it by a test/);

    // A list equal to one named list is told that one, not also a list it is one member from.
    const lists = await warmed({ "src/k/cols.ts": 'export const COLS = new Set(["zqid", "zqcreated", "zqupdated", "zqowner"]);\nexport const SELECTABLE = new Set(["zqid", "zqversion", "zqcreated", "zqupdated", "zqowner"]);\n' });
    try {
      rmSync(join(lists, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      const told = (await preToolUse(lists, "Write", { file_path: join(lists, "src/web/app.ts"), content: 'const KEEP = new Set(["zqid", "zqversion", "zqcreated", "zqupdated", "zqowner"]);\nexport const keep = (c: string): boolean => KEEP.has(c);\n' })).context;
      assert.match(told, /this list is `SELECTABLE` in src\/k\/cols\.ts:2\./);
      assert.doesNotMatch(told, /`COLS`/, "the list one member from it is not told beside the equal one");
    } finally {
      rmSync(lists, { recursive: true, force: true });
    }

    // A shell command's writes are looked up after it, by the same classes.
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    mkdirSync(join(root, "src", "c"), { recursive: true });
    writeFileSync(join(root, "src", "c", "shell.ts"), COPY);
    const after = await runHook("PostToolUse", { session_id: SESSION, cwd: root, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "python3 write.py" }, tool_response: {} }, root, { refresh: async () => {}, mirrors: () => {} });
    assert.match(after.stdout, /LINE_EXTENSION/, "a file a shell command wrote is looked up after it");

    // Multi-line Prettier-wrapped === chains still match a named set, while mixed &&/|| expressions never cross &&.
    assert.match(
      await say("src/a/multiline.ts", 'export const ok = (s: string): boolean =>\n  s === "zqpipe" ||\n  s === "zqignore" ||\n  s === "zqinherit" ||\n  s === "zqoverlapped";\n'),
      /`STDIO` in src\/journal\/stores\.ts:3/,
      "Prettier-wrapped multi-line === chain matches its named set"
    );
    assert.equal(
      await say("src/a/mixed.ts", 'export const ok = (s: string, t: string): boolean => s === "zqpipe" && t === "zqignore" || s === "zqinherit" && t === "zqoverlapped";\n'),
      "",
      "mixed &&/|| expressions never form a false === chain across &&"
    );

    // A file a writing tool wrote is not the shell's: an edit that copies nothing leaves the file's older copy unsaid, at the edit and after the next command.
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    rmSync(join(root, "src", "c", "shell.ts"));
    const old = join(root, "src", "c", "old.ts");
    writeFileSync(old, COPY);
    const edit = { file_path: old, old_string: COPY, new_string: `${COPY}export const z = 1;\n` };
    assert.equal((await preToolUse(root, "Edit", { ...edit, new_string: "export const z = 1;\n" })).context, "", "the edit copies nothing");
    writeFileSync(old, `${COPY}export const z = 1;\n`);
    (await runHook("PostToolUse", { session_id: SESSION, cwd: root, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: edit, tool_response: {} }, root, { refresh: async () => {}, mirrors: () => {} })).commit?.();
    const next = await runHook("PostToolUse", { session_id: SESSION, cwd: root, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: {} }, root, { refresh: async () => {}, mirrors: () => {} });
    assert.doesNotMatch(next.stdout, /Restatement/, "the command changed nothing, so the tool's file is not looked at again");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a home this session wrote is advised against later in the session: what a write defines is folded into the session's overlay, by the same strict classes, once a family, and never without a kept index", async () => {
  const root = await warmed();
  try {
    // The kept index knows nothing of these: they are written in this session.
    assert.equal(await land(root, "src/journal/shards.ts", 'export const SHARD = /\\.[0-9a-f]{8}\\.(zqlogl|zqlogseq)$/;\nexport const EVENTS = ["ZqStart", "ZqPre", "ZqTool", "ZqStop"] as const;\nexport const NOTE = "a message, not a home";\n'), "", "the home itself is told nothing");
    const rule = await land(root, "src/lifecycle/status.ts", "export const isShard = (n: string): boolean => /\\.[0-9a-f]{8}\\.(zqlogl|zqlogseq)$/.test(n);\n");
    assert.match(rule, /this pattern is `SHARD` in src\/journal\/shards\.ts:1/, "a rule this session wrote is a home for its later copies");
    const list = await land(root, "src/lifecycle/install.ts", 'const FLAT: ReadonlySet<string> = new Set(["ZqStart", "ZqPre", "ZqTool", "ZqStop"]);\nexport const flat = (e: string): boolean => FLAT.has(e);\n');
    assert.match(list, /this list is `EVENTS` in src\/journal\/shards\.ts:2\./, "and so is a list");
    assert.equal(await land(root, "src/lifecycle/again.ts", 'export const isShard2 = (n: string): boolean => /\\.[0-9a-f]{8}\\.(zqlogl|zqlogseq)$/.test(n);\n'), "", "a family told once is declined by its next copy");
    assert.equal(await land(root, "src/lifecycle/note.ts", 'export const m = "a message, not a home";\n'), "", "prose defines no home");

    // With no kept index, the overlay alone never speaks.
    rmSync(join(root, ".coherence", "mirrors", "advice.json"));
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    assert.equal(await land(root, "src/other/home.ts", 'export const OTHER = "zq-other-home-value";\n'), "");
    assert.equal(await land(root, "src/other/copy.ts", 'export const O = "zq-other-home-value";\n'), "", "cold: nothing folded, nothing said");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a copy in another program than its home is advised as a move, a copy in the same program as an import, and one whose programs are unknown as an import", async () => {
  const root = await warmed({
    "package.json": JSON.stringify({ name: "zqapp", main: "src/srv/worker.ts" }),
    "vite.web.ts": "export default { root: 'src/web' };\n",
    "src/web/index.html": '<script type="module" src="/main.ts"></script>\n',
    "src/web/main.ts": 'import { app } from "./app.ts";\nexport const main = app;\n',
    "src/web/app.ts": "export const app = (): number => 1;\n",
    "src/shared/constants.ts": 'export const ZQ_UNIT = "zq-unit-of-kernel";\n',
    "src/srv/worker.ts": 'import { keep } from "./data.ts";\nimport { other } from "./other.ts";\nimport { COLUMNS } from "./columns.ts";\nexport const worker = [keep, other, COLUMNS];\n',
    "src/srv/other.ts": "export const other = (): number => 2;\n",
    "src/srv/columns.ts": 'export const COLUMNS = new Set(["zqcolid", "zqcolname", "zqcolowner", "zqcolat"]);\n',
    "src/srv/data.ts": 'import { ZQ_UNIT } from "../shared/constants.ts";\nexport const KEEP = new Set(["zqkid", "zqkversion", "zqkcreated", "zqkowner"]);\nexport const keep = (c: string): boolean => KEEP.has(c) && ZQ_UNIT !== c;\n',
  });
  try {
    const say = async (file: string, content: string): Promise<string> => {
      rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      return (await preToolUse(root, "Write", { file_path: join(root, file), content })).context;
    };
    const copy = 'const KEPT = new Set(["zqkid", "zqkversion", "zqkcreated", "zqkowner"]);\nexport const kept = (c: string): boolean => KEPT.has(c);\n';
    // The web build reaches app.ts and not data.ts, a module that is not facts alone: importing would bring the worker's module into the web bundle.
    assert.match(await say("src/web/app.ts", copy), /this list is `KEEP` in src\/srv\/data\.ts:2\. Importing it from src\/srv\/data\.ts would bring into src\/web\/main\.ts's program, which reaches src\/web\/app\.ts, what it does not reach today \(src\/srv\/data\.ts\): move `KEEP` to src\/shared\/constants\.ts, a module of facts src\/srv\/data\.ts imports, and import it in both\./);
    // The worker reaches both other.ts and data.ts: one program, so the import, however much it brings.
    assert.match(await say("src/srv/other.ts", copy), /this list is `KEEP` in src\/srv\/data\.ts:2\. Reuse it: import \{ KEEP \} from "\.\/data\.ts"\./);
    // A home in a module of facts alone brings nothing of the worker into the web bundle: an import.
    assert.match(await say("src/web/app.ts", 'const C = new Set(["zqcolid", "zqcolname", "zqcolowner", "zqcolat"]);\nexport const has = (c: string): boolean => C.has(c);\n'), /this list is `COLUMNS` in src\/srv\/columns\.ts:1\. Reuse it: import \{ COLUMNS \} from "\.\.\/srv\/columns\.ts"\./);
    // A new file belongs to its folder's programs: a new file beside app.ts is the web bundle's, so a move.
    assert.match(await say("src/web/fresh.ts", copy), /would bring into src\/web\/main\.ts's program, which reaches src\/web, what it does not reach today \(src\/srv\/data\.ts\): move `KEEP`/);
    // A new file in a folder no program reaches: unknown, so the import.
    assert.match(await say("src/tools/fresh.ts", copy), /this list is `KEEP` in src\/srv\/data\.ts:2\. Reuse it: import \{ KEEP \} from "\.\.\/srv\/data\.ts"\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a fact stays where its home stands: a copy in a module of facts, or in a folder the home's file imports from, is told to keep it and have the home import it", async () => {
  const root = await warmed({
    "src/shared/core/constants.ts": 'export const ZQ_LIMIT = "zq-limit-of-palette";\n',
    "src/entities/data.ts": 'import { ZQ_LIMIT } from "../shared/core/constants.ts";\nexport const AGG = new Set(["zqsum", "zqavg", "zqmin", "zqmax"]);\nexport const agg = (f: string): boolean => AGG.has(f) && ZQ_LIMIT !== f;\n',
    "src/shared/core/palette.ts": "export const palette = (): number => 1;\n",
    "src/feature/telemetry.ts": 'export const SUMMARY = ["ZqStart", "ZqTool", "ZqStop"];\nexport const summary = (e: string): boolean => SUMMARY.includes(e);\n',
    "mods/zq/hooks.ts": 'export const MOD_EVENTS = ["ZqModA", "ZqModB", "ZqModC"];\nexport const isModEvent = (e: string): boolean => MOD_EVENTS.includes(e);\n',
  });
  try {
    const say = async (file: string, content: string): Promise<string> => {
      rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      return (await preToolUse(root, "Write", { file_path: join(root, file), content })).context;
    };
    // The shared layer data.ts stands on copies its set: shared keeps it, and the entity imports it.
    assert.match(await say("src/shared/core/palette.ts", 'export const AGGS = new Set(["zqsum", "zqavg", "zqmin", "zqmax"]);\nexport const palette = (f: string): boolean => AGGS.has(f);\n'), /this list is `AGG` in src\/entities\/data\.ts:2\. Keep it here: src\/entities\/data\.ts already imports from src\/shared\/core, so name it here, export it, and have src\/entities\/data\.ts import it in place of its own `AGG`\./);
    // A module of facts copying a feature's list keeps it; the feature imports it.
    assert.match(await say("src/feature/events.ts", 'export const EVENTS = ["ZqStart", "ZqTool", "ZqStop"];\nexport const TOOLS = new Set(["ZqTool"]);\nexport type ZqEvent = string;\n'), /this list is `SUMMARY` in src\/feature\/telemetry\.ts:1\. Keep it here: src\/feature\/events\.ts is a module of facts, so name it here, export it, and have src\/feature\/telemetry\.ts import it in place of its own `SUMMARY`\./);
    // The core never imports from a mod: it keeps the fact, and the mod's copy is held by a test.
    assert.match(await say("src/feature/mod-events.ts", 'const M = ["ZqModA", "ZqModB", "ZqModC"];\nexport const isM = (e: string): boolean => M.includes(e);\n'), /`MOD_EVENTS` in mods\/zq\/hooks\.ts:1\. Keep it in the core: name it in src\/feature\/mod-events\.ts, and hold mods\/zq\/hooks\.ts's `MOD_EVENTS` equal to it by a test/);
    // A mod copying the core's list, however much its file is facts, never has the core import from it: the copy is held by a test.
    const mod = await say("mods/zq/events.ts", 'export const EVENTS = ["ZqStart", "ZqTool", "ZqStop"];\nexport const MORE = new Set(["ZqOther"]);\n');
    assert.match(mod, /if mods\/zq\/events\.ts cannot import from src\/feature\/telemetry\.ts, hold the copy equal by a test/);
    assert.doesNotMatch(mod, /Keep it here/);
    // A file that is neither tells the home's import, as ever.
    assert.match(await say("src/feature/report.ts", 'const S = ["ZqStart", "ZqTool", "ZqStop"];\nexport const report = (e: string): boolean => S.includes(e);\n'), /Reuse it: import \{ SUMMARY \} from "\.\/telemetry\.ts"\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the same value in another role is silent: an enum member, a CSS custom property, a list member against a scalar constant, a build tool's config, and a bare word", async () => {
  const root = await warmed({
    "src/k/names.ts": 'export const RECORDINGS = "recordings";\nexport const MODEL = "zq-model-default-7";\nexport const GRAY = "var(--zq-gray-6)";\nexport const BATCH = "zq-batch-key";\n',
  });
  try {
    const say = async (file: string, content: string): Promise<string> => {
      rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      return (await preToolUse(root, "Write", { file_path: join(root, file), content })).context;
    };
    for (const [file, content, why] of [
      ["src/a/flags.ts", 'export enum Flag {\n  Batch = "zq-batch-key",\n  Other = "zq-other",\n}\n', "an enum member's initializer"],
      ["src/a/bar.tsx", 'export const style = { fill: "var(--zq-gray-6)" };\n', "a CSS custom property"],
      ["src/a/models.ts", 'export const MODELS = ["zq-model-default-7", "zq-model-other-8"];\n', "a list member against a scalar constant"],
      ["src/a/models2.ts", 'export const MORE = [\n  "zq-model-other-9",\n  "zq-model-default-7",\n];\n', "a member of a list written over lines"],
      ["src/a/aliases.ts", 'export const ALIASES: Record<string, string> = {\n  "zq-model-default-7": "default",\n};\n', "an object literal's key"],
      ["vite.config.ts", 'export default { name: "zq-batch-key" };\n', "a build tool's config"],
      ["src/a/flags2.ts", 'export const isRec = (k: string): boolean => k === "recordings";\n', "a short word the copy does not bind"],
    ] as const) assert.equal(await say(file, content), "", why);
    assert.equal(await say("src/a/key.ts", 'export const KEY = "recordings";\n'), "", "a bare word is the reading's, even bound to a constant of its own");
    assert.match(await say("src/a/batch.ts", 'export const send = (b: string): string => b + "zq-batch-key";\n'), /"zq-batch-key" is `BATCH`/, "a value in an ordinary role is told");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one home per written value: a rule two homes accept names the one the project imports most, and says once that the other is itself a copy of it", async () => {
  const root = await warmed({
    "src/h/events.ts": 'export const TOOLHOOKS: ReadonlySet<string> = new Set(["ZqPreTool", "ZqPostTool"]);\n',
    "src/h/status.ts": 'export const STATUSHOOKS: ReadonlySet<string> = new Set(["ZqPreTool", "ZqPostTool"]);\n',
    "src/h/a.ts": 'import { TOOLHOOKS } from "./events.ts";\nexport const a = TOOLHOOKS;\n',
    "src/h/b.ts": 'import { TOOLHOOKS } from "./events.ts";\nexport const b = TOOLHOOKS;\n',
  });
  try {
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    const told = (await preToolUse(root, "Write", { file_path: join(root, "src/h/agent.ts"), content: 'export const isTool = (e: string): boolean => e === "ZqPreTool" || e === "ZqPostTool";\n' })).context;
    const lines = told.split("\n").filter((l) => l.startsWith("Restatement:"));
    assert.equal(lines.length, 1, told);
    assert.match(lines[0]!, /accepts what `TOOLHOOKS` in src\/h\/events\.ts:1 accepts \(`STATUSHOOKS` in src\/h\/status\.ts is itself a copy of it\)/);
    // A write that binds one home's name again is that home's move or second definition, said at the stop: the other home is told now.
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    const again = (await preToolUse(root, "Write", { file_path: join(root, "src/h/agent2.ts"), content: 'export const TOOLHOOKS = 1;\nexport const isTool = (e: string): boolean => e === "ZqPreTool" || e === "ZqPostTool";\n' })).context;
    assert.match(again, /accepts what `STATUSHOOKS` in src\/h\/status\.ts:1 accepts \(`TOOLHOOKS` in src\/h\/events\.ts is itself a copy of it\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** One write in each of the four classes, by the class it is told in. */
const ONE_OF_EACH: Record<string, [string, string]> = {
  constant: ["src/a/one.ts", COPY],
  list: ["src/a/list.ts", 'export const MY = ["zqpipe", "zqignore", "zqinherit", "zqoverlapped"];\n'],
  rule: ["src/a/rule.ts", "export const R = /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/;\n"],
  parser: ["src/a/parse.ts", 'import type { ZqTime } from "../lifecycle/times.ts";\nexport function readZq(text: string): ZqTime[] {\n  return text.split("\\n").flatMap((l) => { const t = JSON.parse(l) as Partial<ZqTime>; return typeof t.zqat === "string" && typeof t.zqevent === "string" && typeof t.zqms === "number" ? [t as ZqTime] : []; });\n}\n'],
};

/** Which of the four writes are told, under a config's restatements key written to the working tree, each in a fresh session state. */
async function toldUnder(root: string, restatements: unknown): Promise<string[]> {
  writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ name: "zqadvice", ...(restatements === undefined ? {} : { restatements }) }));
  const told: string[] = [];
  for (const [cls, [file, content]] of Object.entries(ONE_OF_EACH)) {
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    if ((await preToolUse(root, "Write", { file_path: join(root, file), content })).context !== "") told.push(cls);
  }
  return told;
}

test("a config entry silences what it names and nothing else: the restatements key's data, scripts and values, and its advice entry's quiet paths, value patterns and classes off, each silence their own writes and homes, read from the working tree at the next write; an entry the config cannot hold silences the advice and makes no reading", async () => {
  const root = await warmed();
  try {
    const all = ["constant", "list", "rule", "parser"];
    assert.deepEqual(await toldUnder(root, undefined), all, "untuned, each class speaks");
    const cases: [unknown, string[], string][] = [
      [{ data: ["src/a/one.ts"] }, ["list", "rule", "parser"], "a data file is silent"],
      [{ scripts: ["src/a/list.ts"] }, ["constant", "rule", "parser"], "a script is silent"],
      [{ values: ["^\\.zqjsonl$"] }, ["list", "rule", "parser"], "a value the count leaves out is never named; the rule that holds the same word still speaks"],
      [{ advice: { quiet: ["src/a/rule.ts"] } }, ["constant", "list", "parser"], "a quiet path is silent"],
      [{ advice: { quiet: ["src/a/*.ts"] } }, [], "a quiet glob silences every file it matches"],
      [{ advice: { values: ["^zq(?:pipe|ignore|inherit|overlapped)$"] } }, ["constant", "rule", "parser"], "a list is named when every member is"],
      [{ advice: { values: ["^zqpipe$"] } }, all, "a pattern one member of a list matches names no list"],
      [{ advice: { off: ["rule"] } }, ["constant", "list", "parser"], "a class off is silent, the others speak"],
      [{ advice: { quiet: ["src/journal"] } }, ["parser"], "a home in a quiet folder is pointed to by no write"],
    ];
    for (const [restatements, expected, why] of cases) assert.deepEqual(await toldUnder(root, restatements), expected, why);
    assert.deepEqual(await toldUnder(root, { advice: { off: ["rules"] } }), [], "an entry the config cannot hold silences the advice until it is fixed");
    // The reading reads the config at the commit: committed, the same entry makes no reading.
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qam", "a wrong entry"], { cwd: root });
    let said = "";
    assert.equal(await mirrorsCommand(root, [], { out: () => {}, err: (s: string) => void (said += s) }), 1, "and makes no reading");
    assert.match(said, /restatements\.advice\.off has no class rules; it takes constant, list, rule, parser, migration/);
    assert.deepEqual(await toldUnder(root, undefined), all, "the entry gone, every class speaks again");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a declined message is proposed as the config entry that would have silenced it, with why, at the stop and in query mirrors; nothing writes the config, and the entry once written silences that message", async () => {
  const root = await warmed();
  try {
    const config = join(root, "coherence.config.json");
    const before = readFileSync(config, "utf8");
    await preToolUse(root, "Write", { file_path: join(root, "src/a/one.ts"), content: COPY });
    await preToolUse(root, "Write", { file_path: join(root, "src/a/two.ts"), content: COPY });
    await preToolUse(root, "Write", { file_path: join(root, "src/b/x.ts"), content: '// differs on purpose from src/journal/stores.ts:SHARD_SUFFIX: a looser read for the legacy layout\nexport const S = /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/;\n' });
    const stop = adviceStopText(root, SESSION);
    assert.match(stop, /Tuning: declined advice; the coherence\.config\.json entries that would have silenced it, to propose to the owner and write only once confirmed: /);
    assert.match(stop, /restatements\.advice\.values "\^\\\\\.zqjsonl\$" \("\.zqjsonl": src\/a\/two\.ts wrote it again after being told it is `LINE_EXTENSION` in src\/journal\/stores\.ts:1\)/);
    assert.match(stop, /restatements\.advice\.quiet "src\/b\/x\.ts" \(the rule copy here: src\/b\/x\.ts says it differs on purpose from `SHARD_SUFFIX` in src\/journal\/stores\.ts:2\)/);
    assert.equal(stop.split("\n").length, 1, "one line");
    let out = "";
    assert.equal(await mirrorsCommand(root, [], { out: (s: string) => void (out += s), err: () => {} }), 0);
    assert.match(out, /Tuning: declined advice; .*restatements\.advice\.values "\^\\\\\.zqjsonl\$"/);
    let json = "";
    assert.equal(await mirrorsCommand(root, ["--json"], { out: (s: string) => void (json += s), err: () => {} }), 0);
    assert.deepEqual((JSON.parse(json) as { tuning: { key: string; entry: string }[] }).tuning.map((t) => [t.key, t.entry]), [["restatements.advice.values", "^\\.zqjsonl$"], ["restatements.advice.quiet", "src/b/x.ts"]]);
    assert.equal(readFileSync(config, "utf8"), before, "a decline is proposed, never written");
    // Confirmed and written, the proposed entry silences the message it was proposed for AND disappears from proposals.
    writeFileSync(config, JSON.stringify({ name: "zqadvice", restatements: { advice: { values: ["^\\.zqjsonl$"], quiet: ["src/b/x.ts"] } } }));
    let afterConfirm = "";
    assert.equal(await mirrorsCommand(root, ["--json"], { out: (s: string) => void (afterConfirm += s), err: () => {} }), 0);
    assert.deepEqual((JSON.parse(afterConfirm) as { tuning: unknown[] }).tuning, [], "confirmed config entries stop being re-proposed");
    assert.doesNotMatch(adviceStopText(root, SESSION), /Tuning:/, "confirmed config entries stop being proposed at the stop");
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/a/two.ts"), content: COPY })).context, "");
    assert.equal((await preToolUse(root, "Write", { file_path: join(root, "src/b/x.ts"), content: "export const S = /\\.[0-9a-f]{8}\\.(zqjsonl|zqjsonseq)\\b/;\n" })).context, "");

    // A shell formatter rewriting the exact same file after it was told never records a false decline.
    writeFileSync(config, before);
    rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
    await preToolUse(root, "Write", { file_path: join(root, "src/a/fmt.ts"), content: COPY });
    const recheck = sessionAdvice(root, SESSION, [{ file: "src/a/fmt.ts", text: COPY, existing: COPY }], Date.now, { recheck: true });
    recheck.commit();
    assert.equal(recheck.text, "", "formatter recheck on the same file stays silent");
    assert.equal(adviceStopText(root, SESSION), "", "formatter recheck creates no false decline or proposal");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("write-time advice looks a write up within the hook latency budget: a few milliseconds against an index of thousands of homes", async (t) => {
  // Lookups are by map and by a shared word, so their time does not grow with the index: the same write against an index a hundred times larger costs about the same.
  const indexOf = (n: number): AdviceIndex => ({
    version: 2, commit: "0".repeat(40), at: "2026-11-25T00:00:00Z", importExtension: true, testFolders: ["test", "tests", "__tests__"], quiet: [],
    constants: Array.from({ length: n }, (_, i) => ({ value: `zq-constant-${i}`, name: `C${i}`, file: `src/c${i % 50}.ts`, line: 1, exported: true, copies: [] })),
    lists: Array.from({ length: Math.floor(n / 2.5) }, (_, i) => ({ members: [`zqa${i}`, `zqb${i}`, `zqc${i}`, `zqd${i}`], name: `L${i}`, file: `src/l${i % 50}.ts`, line: 1, exported: true, copies: [] })),
    rules: Array.from({ length: 500 }, (_, i) => ({ kind: "regex" as const, pattern: `\\.zqr${i}$`, flags: "", name: `R${i}`, file: `src/r${i}.ts`, line: 1, exported: true, copies: [] })),
    parsers: [],
  });
  const text = Array.from({ length: 400 }, (_, i) => `export const v${i} = ["zqa${i}", "zqb${i}", "zqc${i}"]; const s${i} = "zq-constant-${i}"; const r${i} = /\\.zqr${i % 500}$/;`).join("\n");
  const timed = (n: number): { p50: number; p95: number } => {
    const root = mkdtempSync(join(tmpdir(), "coherence-advice-big-"));
    try {
      recordAdviceIndex(root, indexOf(n));
      const loaded = loadAdvice(root)!;
      const times: number[] = [];
      for (let k = 0; k < 15; k++) {
        const t0 = performance.now();
        adviceFor(loaded, "src/new.ts", text);
        times.push(performance.now() - t0);
      }
      times.sort((x, y) => x - y);
      return { p50: times[7]!, p95: times[14]! };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const small = timed(500);
  const large = timed(50_000);
  assert.ok(large.p50 < 4 * small.p50 + 5, `a 100 times larger index costs ${(large.p50 / small.p50).toFixed(1)} times as much (${small.p50.toFixed(1)} ms, ${large.p50.toFixed(1)} ms)`);
  assert.ok(large.p95 < 250, `p95 ${large.p95.toFixed(1)} ms for a 400-line write against 70,500 homes`);

  // Deep import-chain scale shape: advice.json stays linear in |V|+|E| (never O(|V|^2) transitive reaches), cold load stays fast, and transitive cycle detection still fires.
  const chainRoot = mkdtempSync(join(tmpdir(), "coherence-advice-chain-"));
  try {
    const N = 150;
    mkdirSync(join(chainRoot, "src"), { recursive: true });
    for (let i = 0; i < N; i++) {
      const imp = i + 1 < N ? `import { V_${i + 1} } from "./m${i + 1}.ts";\nexport const U_${i} = V_${i + 1};\n` : "";
      const list = i === 0 ? `export const ZQ_CHAIN_LIST = ["zqchainalpha", "zqchainbeta", "zqchaingamma"];\n` : "";
      writeFileSync(join(chainRoot, `src/m${i}.ts`), `${imp}${list}export const V_${i} = "zq-chain-val-${i}";\n`);
    }
    const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: chainRoot, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "chain");
    const reading = await readMirrors(chainRoot, { history: false });
    assert.ok(reading.advice !== undefined, "reading produced advice index");
    assert.equal(reading.advice.reaches, undefined, "advice.json omits quadratic reaches transitive closure");
    recordAdviceIndex(chainRoot, reading.advice);
    const adviceBytes = statSync(join(chainRoot, ".coherence", "mirrors", "advice.json")).size;
    // A quadratic reaches closure over 150 files holds ~11,250 path strings (~180 KB+); linear importsOf stays well under 64 KB.
    assert.ok(adviceBytes < 64 * 1024, `advice.json stayed linear (${adviceBytes} bytes for ${N}-file import chain)`);
    const loadStart = performance.now();
    const chainLoaded = loadAdvice(chainRoot)!;
    const coldLoadMs = performance.now() - loadStart;
    assert.ok(coldLoadMs < 100, `cold loadAdvice on ${N}-file import chain took ${coldLoadMs.toFixed(1)} ms`);
    const cycleAdvice = adviceFor(chainLoaded, `src/m${N - 1}.ts`, 'export const V_149 = "zq-chain-val-149";\nexport function f1() { return 1; }\nexport function f2() { return 2; }\nconst COPY = ["zqchainalpha", "zqchainbeta", "zqchaingamma"];\n');
    assert.match(cycleAdvice[0]?.text ?? "", /src\/m0\.ts imports src\/m149\.ts, so importing back would make a cycle/, "on-demand importsOf walk detects 149-hop transitive cycle");
  } finally {
    rmSync(chainRoot, { recursive: true, force: true });
  }

  // Cold load of a 2,000-file direct import map stays well inside the hook latency budget.
  const mapRoot = mkdtempSync(join(tmpdir(), "coherence-advice-edges-"));
  try {
    const importsOf: Record<string, string[]> = {};
    for (let i = 0; i < 2000; i++) {
      importsOf[`src/g${i}.ts`] = i + 1 < 2000 ? [`src/g${i + 1}.ts`, `src/g${Math.min(1999, i + 2)}.ts`] : [];
    }
    recordAdviceIndex(mapRoot, { ...indexOf(500), importsOf });
    const t0 = performance.now();
    const loaded = loadAdvice(mapRoot)!;
    const coldMs = performance.now() - t0;
    assert.ok(loaded !== undefined && coldMs < 100, `cold loadAdvice on 2,000-file import map took ${coldMs.toFixed(1)} ms`);
  } finally {
    rmSync(mapRoot, { recursive: true, force: true });
  }

  // The overlay path: a session that wrote a thousand homes still looks a write up inside the budget.
  const root = mkdtempSync(join(tmpdir(), "coherence-advice-overlay-"));
  try {
    recordAdviceIndex(root, indexOf(500));
    const files = Array.from({ length: 50 }, (_, f) => ({ file: `src/written${f}.ts`, text: Array.from({ length: 20 }, (_, k) => `export const W${f}_${k} = "zq-written-${f}-${k}";`).join("\n") }));
    foldWrites(root, "overlay-session", files);
    // Each hook call reads the overlay and folds it in afresh, then looks the edit up: that whole path is what is timed.
    const times: number[] = [];
    let found: ReturnType<typeof adviceFor> = [];
    for (let k = 0; k < 15; k++) {
      const t0 = performance.now();
      const merged = withOverlay(root, "overlay-session", loadAdvice(root)!);
      found = adviceFor(merged, "src/new.ts", 'export const x = "zq-written-7-3";\n');
      times.push(performance.now() - t0);
      assert.equal(merged.index.constants.length, 1500, "the thousand homes are folded in");
    }
    times.sort((x, y) => x - y);
    t.diagnostic(`lookup p50 ${small.p50.toFixed(1)} / ${large.p50.toFixed(1)} ms (700 / 70,500 homes); with an overlay of 1,000 homes p50 ${times[7]!.toFixed(1)} ms, p95 ${times[14]!.toFixed(1)} ms`);
    assert.ok(times[14]! < 50, `an ordinary edit stays a few milliseconds with the overlay (p95 ${times[14]!.toFixed(1)} ms)`);
    assert.match(found[0]?.text ?? "", /`W7_3` in src\/written7\.ts:4/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the stop sweep names each fact the session wrote more than once, in one line, from the session's own advice state alone, never waiting", async () => {
  const root = await warmed();
  try {
    await preToolUse(root, "Write", { file_path: join(root, "src/a/one.ts"), content: COPY });
    await preToolUse(root, "Write", { file_path: join(root, "src/a/two.ts"), content: COPY });
    rmSync(join(root, ".coherence", "mirrors", "advice.json"));
    const t0 = performance.now();
    const line = adviceStopText(root, SESSION);
    assert.ok(performance.now() - t0 < 20, "a read of one small file");
    assert.equal(typeof line, "string", "synchronous: nothing is awaited");
    assert.match(line, /^Restatements: this session wrote a fact more than once: LINE_EXTENSION \(src\/journal\/stores\.ts, written 2 times\)\./);
    assert.equal(line.split("\n").length, 1, "one line");
    assert.equal(adviceStopText(root, "another-session"), "", "a session that copied nothing hears nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a write that binds the home's own name is said at the stop, and only when the home still binds it: a move is told nothing", async () => {
  for (const moved of [false, true]) {
    const root = await warmed();
    try {
      const again = 'export const LINE_EXTENSION = ".zqjsonl";\n';
      assert.equal(await land(root, "src/b/lines.ts", again), "", "the write alone cannot tell a move from a copy, so it is told nothing");
      if (moved) writeFileSync(join(root, "src/journal/stores.ts"), 'export { LINE_EXTENSION } from "../b/lines.ts";\n');
      const line = adviceStopText(root, SESSION);
      if (moved) assert.equal(line, "", "the home moved: nothing to say");
      else assert.match(line, /^Restatements: LINE_EXTENSION is defined in both src\/journal\/stores\.ts and src\/b\/lines\.ts\. Give each one home/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("write-time advice discourages first-time hand lists that mirror a declared union, enum, registry object, or local folder", async () => {
  const root = await warmed({
    "packages/other/package.json": JSON.stringify({ name: "zqother" }),
    "src/flow/stages.ts": 'export type ZqStage = "zqdraft" | "zqreview" | "zqshipped" | "zqarchived";\n',
    "src/flow/channels.ts": 'export enum ZqChannel { Email = "zqemail", Slack = "zqslack", Webhook = "zqwebhook" }\n',
    "src/flow/driver-types.ts": 'export type ZqDriver = "zqpg" | "zqsqlite" | "zqduck";\nexport const DRIVER_COUNT = 3;\n',
    "src/flow/drivers.ts": 'import type { ZqDriver } from "./driver-types.ts";\nexport const ZQ_DRIVERS: Record<ZqDriver, number> = { zqpg: 1, zqsqlite: 2, zqduck: 3 };\n',
    "src/flow/config-shape.ts": 'export interface ZqCfg { zqhost: string; zqport: string; zqdb: string }\nexport const DEFAULT_ZQ_CFG: ZqCfg = { zqhost: "localhost", zqport: "5432", zqdb: "app" };\n',
    "src/mods/alpha.ts": "export const a = 1;\n",
    "src/mods/beta.ts": "export const b = 2;\n",
    "src/mods/gamma.ts": "export const g = 3;\n",
    "src/mods/delta.ts": "export const d = 4;\n",
    "src/mods/epsilon.ts": "export const e = 5;\n",
    "src/mods/zeta.ts": "export const z = 6;\n",
  });
  try {
    const say = async (file: string, content: string): Promise<string> => {
      rmSync(join(root, ".coherence", "mirrors", "advised"), { recursive: true, force: true });
      return (await preToolUse(root, "Write", { file_path: join(root, file), content })).context;
    };

    // 1. Exported string-literal union: exact match anywhere in same package, local 1-missing near match in same folder; cross-folder partial, same-file, and other-package stay quiet.
    assert.match(
      await say("src/feature/board.ts", 'export const STAGES = ["zqdraft", "zqreview", "zqshipped", "zqarchived"];\n'),
      /Hand list: these match `type ZqStage` in src\/flow\/stages\.ts:1\. Export a `const` tuple \(`as const`\) there, derive `type ZqStage = \(typeof …\)\[number\]`/,
      "exact union hand list is discouraged with tuple-derivation guidance"
    );
    assert.match(
      await say("src/flow/summary.ts", 'export const ACTIVE = ["zqdraft", "zqreview", "zqshipped"];\n'),
      /Hand list: these match 3 of 4 members of `type ZqStage` in src\/flow\/stages\.ts:1 \(missing "zqarchived"\)/,
      "local 1-missing near match catches already-drifted first-time hand list"
    );
    assert.equal(await say("src/feature/partial.ts", 'export const ACTIVE = ["zqdraft", "zqreview", "zqshipped"];\n'), "", "cross-folder partial subset stays silent");
    assert.equal(await say("src/flow/stages.ts", 'export const ZQ_STAGES = ["zqdraft", "zqreview", "zqshipped", "zqarchived"] as const;\n'), "", "same file stays silent");
    assert.equal(await say("packages/other/board.ts", 'export const STAGES = ["zqdraft", "zqreview", "zqshipped", "zqarchived"];\n'), "", "another package stays silent");

    // 2. Exported string enum: suggests Object.values(Enum); silent when already using Object.values.
    assert.match(
      await say("src/feature/notify.ts", 'export const CHANNELS = ["zqemail", "zqslack", "zqwebhook"];\n'),
      /Hand list: these match `enum ZqChannel` in src\/flow\/channels\.ts:1\. Reuse it: import \{ ZqChannel \} from "\.\.\/flow\/channels\.ts", then derive with `Object\.values\(ZqChannel\)`/,
      "string enum hand list suggests Object.values"
    );
    assert.equal(
      await say("src/feature/notify-ok.ts", 'import { ZqChannel } from "../flow/channels.ts";\nexport const CHANNELS = Object.values(ZqChannel);\nconst fallback = ["zqemail", "zqslack", "zqwebhook"];\n'),
      "",
      "file already calling Object.values stays silent"
    );

    // 3. Exported registry object keys: suggests Object.keys(REGISTRY); upstream source file (type-only dep) and named record shapes stay silent.
    assert.match(
      await say("src/feature/db.ts", 'export const DRIVERS = ["zqpg", "zqsqlite", "zqduck"];\n'),
      /Hand list: these match `type ZqDriver` in src\/flow\/driver-types\.ts:1/,
      "when both union and Record<Union> exist, union wins on priority"
    );
    const loaded = loadAdvice(root)!;
    const keysOnly = { ...loaded, byUniverseMember: new Map([...loaded.byUniverseMember].map(([k, v]) => [k, v.filter((u) => u.kind === "keys")])) };
    const keysHit = adviceFor(keysOnly, "src/feature/db.ts", 'export const DRIVERS = ["zqpg", "zqsqlite", "zqduck"];\n');
    assert.equal(keysHit.length, 1);
    assert.match(keysHit[0]!.text, /keys of `ZQ_DRIVERS` in src\/flow\/drivers\.ts:2\. Reuse it: import \{ ZQ_DRIVERS \} from "\.\.\/flow\/drivers\.ts", then derive with `Object\.keys\(ZQ_DRIVERS\)`/);
    assert.deepEqual(
      adviceFor(keysOnly, "src/flow/driver-types.ts", 'export const DRIVERS = ["zqpg", "zqsqlite", "zqduck"];\n'),
      [],
      "upstream source file imported via import type is never flagged against downstream Record<SourceType, ...>"
    );
    assert.equal(await say("src/feature/cfg.ts", 'export const FIELDS = ["zqhost", "zqport", "zqdb"];\n'), "", "object typed as a named record interface is never a registry universe");

    // 4. On-demand local folder check: 5 of 6 sibling filenames in src/mods/ fire; unrelated/generic strings stay silent.
    assert.match(
      await say("src/mods/registry.ts", 'export const ALL = ["alpha", "beta", "gamma", "delta", "epsilon"];\n'),
      /Hand list: these match 5 of 6 files in `src\/mods\/`\. Derive the list from the folder or a registry/,
      "on-demand local folder check catches hand-enumerated sibling filenames"
    );
    assert.equal(await say("src/mods/other.ts", 'export const OTHER = ["one", "two", "three", "four", "five"];\n'), "", "unrelated strings stay silent");

    // 5. Tuning: restatements.advice.off: ["universe"] silences universe advice while leaving named list advice active.
    writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ restatements: { advice: { off: ["universe"] } } }));
    assert.equal(await say("src/feature/board.ts", 'export const STAGES = ["zqdraft", "zqreview", "zqshipped", "zqarchived"];\n'), "", "off: universe silences union advice");
    assert.equal(await say("src/mods/registry.ts", 'export const ALL = ["alpha", "beta", "gamma", "delta", "epsilon"];\n'), "", "off: universe silences local folder advice");
    assert.match(await say("src/feature/stdio.ts", 'export const MY = ["zqpipe", "zqignore", "zqinherit", "zqoverlapped"];\n'), /this list is `STDIO`/, "off: universe leaves list advice active");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
