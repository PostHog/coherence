/**
 * The hooks' cost without losing their reading: the stop predicts for the
 * session's own patch and says what it found, the instrument is warmed before
 * the stop that needs it, and practice delivery reads the practices the light
 * way and the same ones.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { lastSnapshot, patchFingerprint, recordWriteTrace, sessionPatch, snapshotInBackground, snapshotSession, snapshotSlot, traceFile, type Snapshot } from "../economy/trace.ts";
import { WARM_UP, economyStopText, editContext, runHook, specBlock } from "./hook.ts";
import { pendingCandidates } from "../lexicon/work.ts";
import { TypeScriptAdapter } from "../../plugins/typescript/typescript.ts";
import { deliveryPractices } from "./practice-delivery.ts";
import { projectPractices } from "../spec/model.ts";
import { countingGit } from "../adapters/git-count-fixture.ts";
import { lastHookWork } from "../core/index.ts";
import { serve, serverPaths, type Serving } from "../enforcement/server.ts";
import { withWarmAdapter } from "../enforcement/run.ts";
import { loadRuns, pendingDeferredChecks } from "../enforcement/record.ts";

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "coherence-hook-speed-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  return root;
}

test("a stop predicts for the session's own writes: never another session's or a person's uncommitted change, an ignored folder, or a file since removed", () => {
  const root = repo({ "coherence.config.json": JSON.stringify({ name: "p", ignore: ["promo"] }), "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n", "promo/x.js": "x\n" });
  try {
    writeFileSync(join(root, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(root, "src/b.ts"), "export const b = 2;\n"); // someone else's edit: the session never wrote it
    writeFileSync(join(root, "promo/x.js"), "y\n");
    writeFileSync(join(root, "src/gone.ts"), "export const g = 1;\n");
    recordWriteTrace(root, "s1", ["src/a.ts", "promo/x.js", "src/gone.ts"]);
    rmSync(join(root, "src/gone.ts"));
    assert.deepEqual(sessionPatch(root, "s1"), ["src/a.ts"]);
    assert.deepEqual(sessionPatch(root, "s2"), [], "a session that wrote nothing has no patch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("regulate says no economy line unless the config asks for one, and records the snapshot either way; asked, it names the files the prediction found beyond what the session wrote, and which of them it never read", async () => {
  const snapshot = (predicted: string[], read: string[]): Snapshot => ({ kind: "snapshot", at: "2026-10-06T00:00:00.000Z", session: "s1", commit: null, changed: ["src/a.ts"], read, predicted, tokens: 0, instrument: { language: "typescript", server: "warm" } });
  const text = economyStopText(snapshot(["src/a.ts", "src/b.ts", "src/c.ts", "src/A.spec.md"], ["src/b.ts"]));
  assert.match(text, /^Economy: this session wrote 1 file; the prediction names 3 other files that rely on them or that they rely on, and the session read 1 of them\. Not read: src\/c\.ts, src\/A\.spec\.md\.$/);
  assert.equal(economyStopText(snapshot(["src/a.ts"], [])), "", "nothing beyond the session's own files says nothing");
  assert.equal(economyStopText(undefined), "");
  const root = repo({ "coherence.config.json": JSON.stringify({ name: "p" }), "src/A.spec.md": "# A\n\nAn a.\n", "src/a.ts": "export const a = 1;\n" });
  try {
    writeFileSync(join(root, "src/a.ts"), "export const a = 2;\n");
    recordWriteTrace(root, "s1", ["src/a.ts"]);
    recordWriteTrace(root, "a1", ["src/a.ts"]);
    const door = ((_root, take) => take(undefined, undefined, "no server in this test")) as typeof withWarmAdapter;
    const subagent = await runHook("SubagentStop", { cwd: root, session_id: "s1", agent_id: "a1", agent_type: "worker", hook_event_name: "SubagentStop" }, root, { door });
    assert.doesNotMatch(subagent.stdout, /Economy/, "a subagent stop says no economy line by default");
    const stop = await runHook("Stop", { cwd: root, session_id: "s1" }, root, { door });
    assert.doesNotMatch(stop.stdout, /Economy/, "nor does a stop");
    for (const session of ["a1", "s1"]) {
      const recorded = lastSnapshot(root, session);
      assert.deepEqual(recorded?.changed, ["src/a.ts"], `${session}'s snapshot, which calibrate reads, is recorded all the same`);
      assert.ok(recorded?.predicted.includes("src/A.spec.md"), "with the prediction the line would have named");
    }
    writeFileSync(join(root, "coherence.config.json"), JSON.stringify({ name: "p", economyLine: true }));
    const asked = await runHook("Stop", { cwd: root, session_id: "s1" }, root, { door });
    assert.match(asked.stdout, /Economy: this session wrote 1 file; the prediction names 1 other file that rely on them or that they rely on, and the session read 0 of them\. Not read: src\/A\.spec\.md\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop starts the snapshot detached, with a fingerprint that moves only with the patch, and reports the newest one already recorded", async () => {
  const root = repo({ "coherence.config.json": JSON.stringify({ economyLine: true }), "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" });
  try {
    writeFileSync(join(root, "src/a.ts"), "export const a = 2;\n");
    recordWriteTrace(root, "s1", ["src/a.ts"]);
    const recorded: Snapshot = { kind: "snapshot", at: "2026-10-20T00:00:00.000Z", session: "s1", commit: null, changed: ["src/a.ts"], read: [], predicted: ["src/a.ts", "src/b.ts"], tokens: 0, instrument: { language: "typescript", server: "warm" }, fingerprint: patchFingerprint(root, ["src/a.ts"], 0) };
    appendFileSync(traceFile(root, "s1"), `${JSON.stringify(recorded)}\n`);
    const started: string[] = [];
    const options = { snapshot: (r: string, session: string, fingerprint: string) => void started.push(`${session} ${fingerprint}`), door: (() => assert.fail("the stop never waits on the instrument")) as never };
    const stop = await runHook("Stop", { cwd: root, session_id: "s1" }, root, options);
    assert.match(stop.stdout, /Economy: this session wrote 1 file; the prediction names 1 other file .* Not read: src\/b\.ts\./);
    await runHook("Stop", { cwd: root, session_id: "s1" }, root, options);
    writeFileSync(join(root, "src/a.ts"), "export const a = 3;\n");
    const edited = await runHook("Stop", { cwd: root, session_id: "s1" }, root, options);
    assert.match(edited.stdout, /Economy \(as of an earlier patch\): /, "the same file edited again leaves the recorded snapshot stale");
    assert.equal(started.length, 3);
    assert.equal(started[0], started[1], "an unchanged patch keeps its fingerprint, so no second closure starts");
    assert.notEqual(started[1], started[2], "an edit moves it, so the newer patch supersedes");
    // What the production stop starts, with a command that exits at once standing in for economy --snapshot.
    const fingerprint = patchFingerprint(root, ["src/a.ts"], 0);
    const quick = [process.execPath, "-e", ""];
    writeFileSync(snapshotSlot(root, "s1"), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), fingerprint }));
    await snapshotSession(root, "s1", ((_root, take, given) => {
      const answer = given?.onNoServer?.(undefined);
      return take(undefined, undefined, typeof answer === "string" ? answer : answer?.reason);
    }) as typeof withWarmAdapter);
    assert.equal(await snapshotInBackground(root, "s1", fingerprint, quick), false, "a stop on the same patch with no server loaded starts no snapshot process");
    assert.equal(await snapshotInBackground(root, "s1", fingerprint, quick), false, "nor at any stop after it");
    mkdirSync(dirname(serverPaths(root).pointer), { recursive: true });
    writeFileSync(serverPaths(root).pointer, JSON.stringify({ pid: process.pid }));
    assert.equal(await snapshotInBackground(root, "s1", fingerprint, quick), true, "a snapshot that found no server loaded is taken again on the same patch once a server is recorded");
    assert.equal(await snapshotInBackground(root, "s1", fingerprint, quick), false, "and once only");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the instrument starts at the first edit whose check finds no server loaded, never at a session start or prompt, and the stop makes the check the edit deferred", { timeout: 120_000 }, async () => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const root = repo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    "coherence.config.json": JSON.stringify({ language: "typescript" }),
    "Fixture.spec.md": spec,
    "src/a.ts": "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  let serving: Serving | undefined;
  try {
    const warmed: string[] = [];
    const options = { stopWaitMs: 300, editWaitMs: 300, warm: (r: string) => warmed.push(r) > 0 };
    for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"] as const) {
      (await runHook(event, { cwd: root, session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } }, root, options)).commit?.();
    }
    assert.deepEqual(warmed, [], "no start, prompt or tool use that writes nothing starts it");
    const edit = await runHook("PostToolUse", { cwd: root, session_id: "s1", tool_name: "Edit", tool_input: { file_path: join(root, "src/a.ts") } }, root, options);
    assert.deepEqual(warmed, [root], "the edit that needs it starts it");
    assert.match(edit.stdout, /could not check 1 chokepoint invariant at this edit: no language server was loaded for this project, so one is starting now; this turn's stop checks this edit/);
    const subagent = { cwd: root, session_id: "s1", agent_id: "a1", agent_type: "worker" };
    await runHook("PostToolUse", { ...subagent, tool_name: "Edit", tool_input: { file_path: join(root, "src/a.ts") } }, root, options);
    const subagentStop = await runHook("SubagentStop", { ...subagent, hook_event_name: "SubagentStop" }, root, options);
    assert.match(subagentStop.stdout, /the language server is still loading; the coordinator's next stop checks these edits/, "a subagent that stops before the server loads hands its check on");
    const early = await runHook("Stop", { cwd: root, session_id: "s1" }, root, options);
    assert.match(early.stdout, /the language server is still loading; the next stop checks these edits/, "a stop with no server listening starts it again and keeps the check");
    // Deferred checks are persisted with deferred: true (never silent if a session ends here) and surfaced at the next session's orient.
    const deferredRecords = loadRuns(root).records;
    assert.ok(deferredRecords.length > 0 && deferredRecords.every((r) => r.invariants.every((e) => e.deferred === true)), "deferred entries are persisted with deferred: true");
    assert.deepEqual(pendingDeferredChecks(deferredRecords).map((d) => d.files), [["src/a.ts"]], "pending deferred check names the edited file");
    assert.match(specBlock(root), /Deferred checks \(1\): edits to src\/a\.ts wait on a chokepoint check since /, "orient surfaces the unchecked edit as an advisory note");
    serving = await serve(root, { idleMs: 120_000 });
    await withWarmAdapter(root, async () => {});
    const stop = await runHook("Stop", { cwd: root, session_id: "s1" }, root, options);
    assert.match(stop.stdout, /could not check 1 chokepoint invariant at an edit before this stop:\\n\s+○ [^:]*ghost door: /, "the loaded server makes the deferred check, the subagent's handed on with it");
    assert.deepEqual(pendingDeferredChecks(loadRuns(root).records), [], "once the stop makes the check, the pending deferred advisory clears");
    assert.doesNotMatch(specBlock(root), /Deferred checks/, "orient drops the advisory once the deferred check ran");
    const again = await runHook("Stop", { cwd: root, session_id: "s1" }, root, options);
    assert.doesNotMatch(again.stdout, /before this stop/, "a check made is not made again");
  } finally {
    await serving?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an edit whose server loads within the latency budget makes its check at the edit, and puts nothing off to the stop", { timeout: 120_000 }, async () => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const root = repo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    "coherence.config.json": JSON.stringify({ language: "typescript" }),
    "Fixture.spec.md": spec,
    "src/a.ts": "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  let serving: Serving | undefined;
  try {
    // The edit's start stands in for WARM_UP: it starts the server detached and returns, and the edit waits for it to load.
    const options = { editWaitMs: 60_000, stopWaitMs: 300, warm: (r: string) => (void serve(r, { idleMs: 120_000 }).then((s) => (serving = s)), true) };
    const edit = await runHook("PostToolUse", { cwd: root, session_id: "s2", tool_name: "Edit", tool_input: { file_path: join(root, "src/a.ts") } }, root, options);
    assert.match(edit.stdout, /could not check 1 chokepoint invariant at this edit:\\n\s+○ [^:]*ghost door: /, "the check is made at the edit once the server it started has loaded");
    assert.doesNotMatch(edit.stdout, /this turn's stop checks this edit/);
    const stop = await runHook("Stop", { cwd: root, session_id: "s2" }, root, options);
    assert.doesNotMatch(stop.stdout, /before this stop|still loading/, "nothing was put off, so the stop makes no check");
  } finally {
    await serving?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an edit or stop whose warm-up started no server says so at once and puts nothing off, so no later stop waits for it", { timeout: 120_000 }, async (t) => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const root = repo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    "coherence.config.json": JSON.stringify({ language: "typescript" }),
    "Fixture.spec.md": spec,
    "src/a.ts": "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  const was = process.env["COHERENCE_NO_WARM_UP"];
  process.env["COHERENCE_NO_WARM_UP"] = "1";
  t.after(() => (was === undefined ? delete process.env["COHERENCE_NO_WARM_UP"] : (process.env["COHERENCE_NO_WARM_UP"] = was)));
  try {
    assert.equal(WARM_UP(root), false, "the command line's warm-up says it started nothing when the suite turns it off");
    const edited = { cwd: root, session_id: "s3", tool_name: "Edit", tool_input: { file_path: join(root, "src/a.ts") } };
    const none = { editWaitMs: 20_000, stopWaitMs: 20_000, warm: () => false };
    let began = Date.now();
    const edit = await runHook("PostToolUse", edited, root, none);
    assert.ok(Date.now() - began < 10_000, `the edit waits for no server none will start (${Date.now() - began} ms)`);
    assert.match(edit.stdout, /could not check 1 chokepoint invariant at this edit: no language server was loaded for this project, and none could be started, so nothing checks this edit/);
    assert.doesNotMatch(edit.stdout, /one is starting now|this turn's stop checks this edit/);
    began = Date.now();
    const stop = await runHook("Stop", { cwd: root, session_id: "s3" }, root, none);
    assert.ok(Date.now() - began < 10_000, `the stop waits on nothing the edit did not put off (${Date.now() - began} ms)`);
    assert.doesNotMatch(stop.stdout, /before this stop|still loading/, "nothing was put off");
    // A check put off while a server was starting, whose stop then can start none, is said once and dropped.
    await runHook("PostToolUse", edited, root, { editWaitMs: 300, warm: () => true });
    began = Date.now();
    const dropped = await runHook("Stop", { cwd: root, session_id: "s3" }, root, none);
    assert.ok(Date.now() - began < 10_000, `the stop waits for no server none will start (${Date.now() - began} ms)`);
    assert.match(dropped.stdout, /none could be started, so nothing checks these edits/);
    const after = await runHook("Stop", { cwd: root, session_id: "s3" }, root, none);
    assert.doesNotMatch(after.stdout, /before this stop|still loading/, "a dropped check is not kept for the next stop");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop makes the check an edit put off in a sibling project, whatever folder the stop routes to", { timeout: 120_000 }, async (t) => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const project = (name: string): Record<string, string> => ({
    [`${name}/tsconfig.json`]: JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    [`${name}/coherence.config.json`]: JSON.stringify({ language: "typescript" }),
    [`${name}/Fixture.spec.md`]: spec,
    [`${name}/src/a.ts`]: "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  const root = realpathSync(repo({ ...project("pa"), ...project("pb") }));
  const [pa, pb] = [join(root, "pa"), join(root, "pb")];
  process.env["CLAUDE_PROJECT_DIR"] = root;
  t.after(() => delete process.env["CLAUDE_PROJECT_DIR"]);
  let serving: Serving | undefined;
  try {
    const options = { editWaitMs: 300, warm: () => true };
    const edit = await runHook("PostToolUse", { cwd: pb, session_id: "sib", tool_name: "Edit", tool_input: { file_path: join(pa, "src/a.ts") } }, root, options);
    assert.match(edit.stdout, /this turn's stop checks this edit/, "the edit in the sibling project puts its check off");
    serving = await serve(pa, { idleMs: 120_000 });
    await withWarmAdapter(pa, async () => {});
    const stop = await runHook("Stop", { cwd: pb, session_id: "sib" }, root, options);
    assert.match(stop.stdout, /In \S*\/pa:\\nCoherence could not check 1 chokepoint invariant at an edit before this stop/, "the stop routed to the folder it sits in still makes the sibling's check");
  } finally {
    await serving?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop drains its own project and every sibling's put-off checks at once, so it waits for a loading server once, not once per project", { timeout: 120_000 }, async (t) => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const project = (name: string): Record<string, string> => ({
    [`${name}/tsconfig.json`]: JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    [`${name}/coherence.config.json`]: JSON.stringify({ language: "typescript" }),
    [`${name}/Fixture.spec.md`]: spec,
    [`${name}/src/a.ts`]: "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  const root = realpathSync(repo({ ...project("pa"), ...project("pb") }));
  const [pa, pb] = [join(root, "pa"), join(root, "pb")];
  process.env["CLAUDE_PROJECT_DIR"] = root;
  t.after(() => delete process.env["CLAUDE_PROJECT_DIR"]);
  try {
    const edit = { editWaitMs: 300, warm: () => true };
    for (const project of [pa, pb]) await runHook("PostToolUse", { cwd: pb, session_id: "both", tool_name: "Edit", tool_input: { file_path: join(project, "src/a.ts") } }, root, edit);
    // Nothing ever listens, so each project's drain waits the whole stopWaitMs; its warm-up marks when that wait began.
    const began = new Map<string, number>();
    const stopWaitMs = 3_000;
    const stop = await runHook("Stop", { cwd: pb, session_id: "both" }, root, { stopWaitMs, warm: (r: string) => (began.set(r, Date.now()), true) });
    assert.deepEqual([...began.keys()].sort(), [pa, pb], "both projects' drains waited");
    const apart = Math.abs((began.get(pa) ?? 0) - (began.get(pb) ?? 0));
    assert.ok(apart < stopWaitMs / 2, `the two waits ran together, not one after the other (${apart} ms apart)`);
    const here = stop.stdout.indexOf("the language server is still loading");
    const there = stop.stdout.indexOf(`In ${pa}:`);
    assert.ok(here >= 0 && there > here, "the stop's own project is said first, then each sibling");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("practice delivery reads the same practices as the spec model, through git's listing of practice files alone", () => {
  const spec = "# Widget\n\nWidgets turn.\n\n## invariants\n";
  const practice = (name: string) => `- ${name}: A knob is oiled before it turns.\n  when: command turn-knob\n  step: oil it\n  learned: d-0000abcd\n  because: dry knobs seize\n`;
  const root = repo({
    "src/widget/Widget.spec.md": spec,
    "src/widget/Widget.practice.md": practice("oil the knob"),
    "src/loose/Loose.practice.md": practice("loose"),
    "coherence.config.json": JSON.stringify({ name: "w", ignore: ["vendor"] }),
    "vendor/v/V.spec.md": spec,
    "vendor/v/V.practice.md": practice("vendored"),
  });
  try {
    const ids = (list: { id: string; version: string }[]) => list.map((p) => `${p.id}@${p.version}`).sort();
    assert.deepEqual(ids(deliveryPractices(root)), ids(projectPractices(root)));
    assert.ok(ids(deliveryPractices(root)).some((id) => id.startsWith("src/widget/oil the knob@")), "the paired practice");
    assert.ok(!ids(deliveryPractices(root)).some((id) => /loose|vendored/.test(id)), "never one beside no spec, nor one in an ignored folder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the prediction resolves a chokepoint invariant only when a given file spells its protected or chokepoint name, or is the module it names", async () => {
  const { spelledInGiven } = await import("../economy/closure.ts");
  const texts = new Map([["src/store.ts", "export function seal() {}\nconst SECRET_COLUMNS = {};\n"], ["src/other.ts", "export const sealed = 1;\n"]]);
  const given = [...texts.keys()];
  assert.equal(spelledInGiven("seal", given, texts), true, "a symbol a given file declares");
  assert.equal(spelledInGiven("SECRET_COLUMNS in store.ts", given, texts), true, "a symbol in a file");
  assert.equal(spelledInGiven("unseal", given, texts), false, "a name no given file spells, even as part of a longer word");
  assert.equal(spelledInGiven("seal", ["src/other.ts"], texts), false, "sealed is not seal");
  assert.equal(spelledInGiven("src/store.ts", given, texts), true, "a module path that is a given file");
  assert.equal(spelledInGiven("src/elsewhere.ts", given, texts), false);
  assert.equal(spelledInGiven("the store's secret columns", given, texts), false, "prose resolves to nothing, so it is never resolved");
});

test("an edit says which chokepoint invariants it could not check, and stays silent only for a value the spec writes as prose", { timeout: 120_000 }, async () => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n- prose door: the secret leaves only one way.\n  protects: the secret columns\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const root = repo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    "coherence.config.json": JSON.stringify({ language: "typescript" }),
    "Fixture.spec.md": spec,
    "src/a.ts": "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  const adapter = new TypeScriptAdapter(root);
  try {
    const text = await editContext(root, { cwd: root, session_id: "s1", tool_name: "Edit", tool_input: { file_path: join(root, "src/a.ts") } }, { adapter });
    assert.match(text, /Coherence could not check 1 chokepoint invariant at this edit:\n {2}○ \.\/ghost door: .*GHOST/, text);
    assert.doesNotMatch(text, /prose door/, "a prose value is the spec's own lack, reported by spec --check");
  } finally {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a protected name in a file of none of the project's languages starts no check at the edit; the same name in its code does", { timeout: 120_000 }, async () => {
  const spec = "# Fixture\n\nA store.\n\n## invariants\n- ghost door: GHOST leaves only through release.\n  protects: GHOST\n  chokepoint: release\n  because: a fixture\n  kinds: none\n";
  const root = repo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, strict: true }, include: ["src/**/*.ts"] }),
    "coherence.config.json": JSON.stringify({ language: "typescript" }),
    "Fixture.spec.md": spec,
    "NOTES.md": "Today I renamed GHOST and kept release.\n",
    "src/a.ts": "// GHOST was renamed away; release stays\nexport function release(): number {\n  return 1;\n}\n",
  });
  const adapter = new TypeScriptAdapter(root);
  const edit = (file: string): Promise<string> => editContext(root, { cwd: root, session_id: "s1", tool_name: "Edit", tool_input: { file_path: join(root, file) } }, { adapter });
  try {
    assert.equal(await edit("NOTES.md"), "", "the notes are prose: no check starts, so none waits on the instrument");
    assert.match(await edit("src/a.ts"), /Coherence could not check 1 chokepoint invariant at this edit/, "the same name in the project's code starts the check");
  } finally {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a tool call's hooks spawn git a fixed number of times, whatever the number of components and practices", async () => {
  const counts: string[] = [];
  for (const n of [1, 6]) {
    const files: Record<string, string> = { "coherence.config.json": JSON.stringify({ name: "p" }) };
    for (let i = 0; i < n; i++) {
      files[`src/c${i}/C${i}.spec.md`] = `# C${i}\n\nA component.\n`;
      files[`src/c${i}/C${i}.practice.md`] = `- list the folder ${i}: Look before you change.\n  when: command ls\n  step: list the folder\n  reach: internal\n  because: fixture\n`;
      files[`src/c${i}/m.ts`] = `export const m${i} = ${i};\n`;
    }
    const root = repo(files);
    const git = countingGit();
    try {
      const input = { cwd: root, session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } };
      const per: number[] = [];
      for (const event of ["PreToolUse", "PostToolUse"] as const) {
        git.reset();
        const answered = await runHook(event, input, root, {});
        per.push(git.calls().length);
        if (event === "PreToolUse") assert.match(JSON.stringify(answered), new RegExp(`list the folder ${n - 1}`), "every practice the command fires is delivered, so the count covers the delivery");
      }
      counts.push(per.join(" "));
    } finally {
      git.restore();
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.equal(counts[1], counts[0], `PreToolUse and PostToolUse over 6 components and practices spawn git as often as over 1: ${counts.join(" vs ")}`);
});

test("the vocabulary coverage reading runs at a tool hook only after a write, and at a prompt only when the tree moved past the kept reading", async () => {
  const root = repo({ "coherence.config.json": JSON.stringify({ name: "p" }), "src/a/A.spec.md": "# A\n\nA component.\n", "src/a/a.ts": "export const a = 1;\n" });
  try {
    const session = "cov";
    mkdirSync(join(root, ".coherence", "lexicon", "sessions"), { recursive: true });
    writeFileSync(join(root, ".coherence", "lexicon", "sessions", `${session}.json`), "{}");
    // The work meter counts every coverage reading a hook call takes, the full reading and an edit's reading of its own files alike.
    let readings = 0;
    const hook = async (event: "PostToolUse" | "UserPromptSubmit", extra: Record<string, unknown>) => {
      await runHook(event, { cwd: root, session_id: session, ...extra }, root, { adapter: undefined, door: async (_r, fn) => fn(undefined, undefined, "no instrument in this test") });
      readings += lastHookWork()?.counts["coverage reading"] ?? 0;
    };
    await hook("PostToolUse", { tool_name: "Read", tool_input: { file_path: join(root, "src/a/a.ts") } });
    await hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls src" } });
    assert.equal(readings, 0, "a tool use that writes nothing cannot move the vocabulary");
    writeFileSync(join(root, "src/a/a.ts"), "export const a = 2;\n");
    await hook("PostToolUse", { tool_name: "Write", tool_input: { file_path: join(root, "src/a/a.ts"), content: "export const a = 2;\n" } });
    assert.equal(readings, 1, "a write reads it");
    await hook("UserPromptSubmit", { prompt: "one" });
    assert.equal(readings, 1, "the first prompt reads nothing: the write kept a reading of this very tree");
    await hook("UserPromptSubmit", { prompt: "two" });
    assert.equal(readings, 1, "a prompt over a tree that has not moved reads nothing");
    writeFileSync(join(root, "src/a/b.ts"), "export const b = 1;\n");
    await hook("UserPromptSubmit", { prompt: "three" });
    assert.equal(readings, 2, "a file someone added between prompts moves the tree");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a start reads the vocabulary when none is kept or the tree moved, keeps the session's baseline at once, and its first edit is judged against it", async () => {
  const root = repo({ "coherence.config.json": JSON.stringify({ name: "p" }), "src/a/A.spec.md": "# A\n\nA component.\n", "src/a/a.ts": "export const a = 1;\n", "docs/note.md": "A note.\n" });
  const options = { adapter: undefined, door: async (_r: unknown, fn: (...args: unknown[]) => unknown) => fn(undefined, undefined, "no instrument in this test") } as Parameters<typeof runHook>[3];
  const baselineOf = (session: string): string => join(root, ".coherence", "lexicon", "sessions", `${session}.json`);
  const hook = async (event: "SessionStart" | "UserPromptSubmit", session: string): Promise<{ readings: number; stdout: string }> => {
    const answered = await runHook(event, { cwd: root, session_id: session, ...(event === "SessionStart" ? { source: "startup" } : { prompt: "go" }) }, root, options);
    answered.commit?.();
    return { readings: lastHookWork()?.counts["coverage reading"] ?? 0, stdout: answered.stdout };
  };
  try {
    assert.equal((await hook("SessionStart", "first")).readings, 1, "with no kept reading the start reads in full");
    assert.ok(existsSync(baselineOf("first")));
    assert.equal((await hook("UserPromptSubmit", "first")).readings, 0, "the first prompt after a start over an unchanged tree reads nothing");
    assert.equal((await hook("SessionStart", "second")).readings, 0, "a start over the tree the kept reading matches reads nothing");
    writeFileSync(join(root, "src/a/b.ts"), "export const b = 1;\n");
    const moved = await hook("SessionStart", "third");
    assert.ok(moved.readings > 0, "a start over a moved tree reads the vocabulary as it now stands");
    assert.doesNotMatch(moved.stdout, /Vocabulary: as read/, "and says nothing of an older reading");
    assert.ok(existsSync(baselineOf("third")), "the session's baseline is kept at its start");
    const note = join(root, "docs/note.md");
    writeFileSync(note, "A note.\nThe `rebate` is new.\nEach `rebate` is paid.\nA `rebate` is clawed back.\n");
    const edit = await runHook("PostToolUse", { cwd: root, session_id: "third", tool_name: "Edit", tool_input: { file_path: note } }, root, options);
    edit.commit?.();
    assert.ok(pendingCandidates(root, "third").terms.includes("rebate"), "an edit right after the start makes its term recur, and the session counts it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
