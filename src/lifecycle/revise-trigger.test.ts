/**
 * The `when: revise` practice trigger: fires on PreToolUse `git commit` when
 * changing existing production source again (earlier on this branch or paired
 * with a test) without a governing spec staged or a matching journal record,
 * stays silent on new features, merges, closure, and non-commit commands, and
 * spawns zero extra git checks on non-commit commands.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { countingGit } from "../adapters/git-count-fixture.ts";
import type { Io } from "../core/index.ts";
import { journalVerbs } from "../journal/cli.ts";
import { runHook } from "./hook.ts";
import { practiceContext, toolUseOf } from "./practice-delivery.ts";
import { stopWarmServers } from "../enforcement/server-fixture.ts";

const SPEC = "# App\n\nAn adopter app.\n\n## invariants\n";

const repos: string[] = [];

after(async () => {
  for (const root of repos) {
    await stopWarmServers(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

function makeRepo(files: Record<string, string>, branch = "main"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "coherence-revise-")));
  repos.push(root);
  git(root, "init", "-q", "-b", branch);
  writeFiles(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "seed");
  return root;
}

function runJournal(root: string, ...argv: string[]): { code: number; out: string[]; err: string[] } {
  const [verb, ...rest] = argv;
  const result = { code: 0, out: [] as string[], err: [] as string[] };
  const io: Io = { cwd: root, now: () => new Date(), out: (l) => result.out.push(l), err: (l) => result.err.push(l) };
  result.code = journalVerbs[verb!]!(rest, io);
  return result;
}

async function preTool(root: string, session: string, command: string, cwd = root): Promise<{ exit: number; context: string }> {
  const res = await runHook("PreToolUse", { cwd, session_id: session, tool_name: "Bash", tool_input: { command } }, root);
  res.commit?.();
  const context = res.stdout === "" ? "" : ((JSON.parse(res.stdout).hookSpecificOutput?.additionalContext as string | undefined) ?? "");
  return { exit: res.exit, context };
}

test("when: revise fires on git commit when existing code changes again without a governing spec or matching record, stays silent on new features, merges, closure, and non-commit commands, and spawns zero extra git checks on non-commit commands", async () => {
  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "adopter", language: "typescript", ignore: ["vendor"] }),
    "src/app/App.spec.md": SPEC,
    "src/app/widget.ts": "export const value = 1;\n",
    "src/app/other.ts": "export const other = 1;\n",
    "src/billing/Billing.spec.md": "# Billing\n\nBilling.\n\n## invariants\n",
    "src/billing/charge.ts": "export const fee = 1;\n",
    "vendor/V.spec.md": "# Vendor\n\nIgnored.\n\n## invariants\n",
    "README.md": "# Adopter\n",
  });

  // Unborn repo (first commit ever) never fires, even with code + test staged together.
  const unborn = realpathSync(mkdtempSync(join(tmpdir(), "coherence-revise-unborn-")));
  repos.push(unborn);
  git(unborn, "init", "-q", "-b", "main");
  writeFiles(unborn, {
    "coherence.config.json": JSON.stringify({ name: "fresh", language: "typescript" }),
    "src/a.ts": "export const a = 1;\n",
    "src/a.test.ts": "export const t = 1;\n",
  });
  git(unborn, "add", "-A");
  assert.equal((await preTool(unborn, "s-unborn", 'git commit -m "initial"')).context, "", "initial commit on unborn HEAD stays silent");

  // Feature branch with an initial change to src/app/widget.ts.
  git(root, "checkout", "-q", "-b", "feat-widget");
  // Record an earlier-commit decision so we verify stale decisions do not silence later commits.
  assert.equal(runJournal(root, "decide", "label button Save", "--because", "copy", "--session", "s-stale", "--agent", "main").code, 0);
  writeFiles(root, { "src/app/widget.ts": "export const value = 2;\n" });
  git(root, "add", "src/app/widget.ts");
  git(root, "commit", "-q", "-m", "initial widget change");

  // Brand-new feature file + new test file staged together is new work, not a repeat edit.
  writeFiles(root, { "src/app/brand-new.ts": "export const n = 1;\n", "src/app/brand-new.test.ts": "export const nt = 1;\n" });
  git(root, "add", "src/app/brand-new.ts", "src/app/brand-new.test.ts");
  assert.equal((await preTool(root, "s-new", 'git commit -m "add brand-new feature"')).context, "", "brand-new source + test stays silent");
  git(root, "reset", "-q", "HEAD");
  rmSync(join(root, "src/app/brand-new.ts"));
  rmSync(join(root, "src/app/brand-new.test.ts"));

  // Revising widget.ts again on the same branch without a record or governing spec fires close a defect.
  writeFiles(root, { "src/app/widget.ts": "export const value = 3;\n" });
  git(root, "add", "src/app/widget.ts");
  const branchRev = await preTool(root, "s-branch", 'git commit -m "fix review feedback"');
  assert.equal(branchRev.exit, 0);
  assert.match(branchRev.context, /revise \(branch code changed again, no record or spec\)/);
  assert.match(branchRev.context, /Practice coherence:src\/journal\/close a defect/);

  // Earlier-commit unrelated decision does not silence this commit.
  assert.match((await preTool(root, "s-stale", 'git commit -m "fix"')).context, /Practice coherence:src\/journal\/close a defect/);

  // Second firing in the same session delivers the one-line reminder, not the whole practice.
  const again = await preTool(root, "s-branch", 'git commit -m "fix review feedback"');
  assert.match(again.context, /delivered whole earlier this session/);

  // Unrelated spec (src/billing/Billing.spec.md) and ignored spec (vendor/V.spec.md) do NOT close src/app/widget.ts.
  writeFiles(root, { "src/billing/Billing.spec.md": "# Billing\n\nBilling.\n\n## invariants\n<!-- edit -->\n" });
  git(root, "add", "src/billing/Billing.spec.md");
  assert.match((await preTool(root, "s-unrel-spec", 'git commit -m "fix"')).context, /Practice coherence:src\/journal\/close a defect/, "unrelated spec does not close src/app");
  git(root, "reset", "-q", "HEAD", "src/billing/Billing.spec.md");
  git(root, "checkout", "--", "src/billing/Billing.spec.md");

  writeFiles(root, { "vendor/V.spec.md": "# Vendor\n\nIgnored edit.\n\n## invariants\n" });
  git(root, "add", "vendor/V.spec.md");
  assert.match((await preTool(root, "s-ign-spec", 'git commit -m "fix"')).context, /Practice coherence:src\/journal\/close a defect/, "ignored spec does not close src/app");
  git(root, "reset", "-q", "HEAD", "vendor/V.spec.md");
  git(root, "checkout", "--", "vendor/V.spec.md");

  // Governing spec (src/app/App.spec.md) DOES close src/app/widget.ts.
  writeFiles(root, { "src/app/App.spec.md": `${SPEC}\n<!-- noted -->\n` });
  git(root, "add", "src/app/App.spec.md");
  assert.equal((await preTool(root, "s-spec", 'git commit -m "fix with spec"')).context, "", "a governing staged spec closes the change");
  git(root, "reset", "-q", "HEAD", "src/app/App.spec.md");
  git(root, "checkout", "--", "src/app/App.spec.md");

  // Unrelated-component decision on this HEAD does NOT close src/app/widget.ts.
  assert.equal(runJournal(root, "decide", "billing rounding", "--about", "src/billing", "--because", "finance", "--session", "s-other-comp", "--agent", "main").code, 0);
  assert.match((await preTool(root, "s-other-comp", 'git commit -m "fix"')).context, /Practice coherence:src\/journal\/close a defect/, "decision about src/billing does not close src/app");

  // Matching decision, defect, resolution, and current-HEAD enactment each suppress revise.
  const decided = runJournal(root, "decide", "keep value 3", "--about", "src/app", "--because", "review asked", "--session", "s-dec", "--agent", "main");
  assert.equal(decided.code, 0, decided.err.join("\n"));
  assert.equal((await preTool(root, "s-dec", 'git commit -m "fix"')).context, "", "matching decision suppresses revise");

  const defected = runJournal(root, "defect", "widget returned 2", "--evidence", "review", "--file", "src/app/widget.ts", "--session", "s-def", "--agent", "main");
  assert.equal(defected.code, 0, defected.err.join("\n"));
  assert.equal((await preTool(root, "s-def", 'git commit -m "fix"')).context, "", "matching defect suppresses revise");

  const defectId = defected.out[0]!.split(/\s+/)[0]!;
  const resolved = runJournal(root, "resolved", defectId, "--because", "fixed instance", "--decision", decided.out[0]!.split(/\s+/)[0]!, "--session", "s-res", "--agent", "main");
  assert.equal(resolved.code, 0, resolved.err.join("\n"));
  assert.equal((await preTool(root, "s-res", 'git commit -m "fix"')).context, "", "matching resolution suppresses revise");

  const enacted = runJournal(
    root,
    "enact",
    "coherence:src/journal/close a defect",
    "--step", "1=skipped:fixture",
    "--step", "2=skipped:fixture",
    "--step", "3=skipped:fixture",
    "--step", "4=skipped:fixture",
    "--step", "5=skipped:fixture",
    "--step", "6=skipped:fixture",
    "--session", "s-enact",
    "--agent", "main",
  );
  assert.equal(enacted.code, 0, enacted.err.join("\n"));
  assert.equal((await preTool(root, "s-enact", 'git commit -m "fix"')).context, "", "current-HEAD enactment suppresses revise");

  // An enactment at Commit 1 does NOT silence a later unclosed change on Commit 2.
  git(root, "commit", "-q", "-m", "commit widget 3");
  writeFiles(root, { "src/app/widget.ts": "export const value = 4;\n" });
  git(root, "add", "src/app/widget.ts");
  assert.match((await preTool(root, "s-enact", 'git commit -m "another unclosed fix"')).context, /Practice coherence:src\/journal\/close a defect/, "earlier commit enactment does not silence a later commit");
  git(root, "reset", "-q", "HEAD", "src/app/widget.ts");
  git(root, "checkout", "--", "src/app/widget.ts");

  // First-time edit to an existing unrelated file alone stays silent.
  writeFiles(root, { "src/app/other.ts": "export const other = 2;\n" });
  git(root, "add", "src/app/other.ts");
  assert.equal((await preTool(root, "s-fresh", 'git commit -m "touch other"')).context, "", "first edit on branch without a test stays silent");

  // Existing production file modified alongside a new regression test fires close a defect.
  writeFiles(root, { "src/app/other.test.ts": "export const t = 1;\n" });
  git(root, "add", "src/app/other.test.ts");
  const codeAndTest = await preTool(root, "s-pair", 'git commit -m "add regression test"');
  assert.equal(codeAndTest.exit, 0);
  assert.match(codeAndTest.context, /revise \(code and test changed together, no record or spec\)/);
  assert.match(codeAndTest.context, /Practice coherence:src\/journal\/close a defect/);

  // `git reset && git add src/app/other.ts && git commit` drops the pre-reset staged test file.
  assert.equal((await preTool(root, "s-reset", 'git reset && git add src/app/other.ts && git commit -m "only other"')).context, "", "git reset before git add drops stale staged test");

  // Test-only, docs-only, --dry-run, and -z commits stay silent.
  git(root, "reset", "-q", "HEAD", "src/app/other.ts");
  assert.equal((await preTool(root, "s-test-only", 'git commit -m "test only"')).context, "", "test-only commit stays silent");
  git(root, "reset", "-q", "HEAD", "src/app/other.test.ts");

  writeFiles(root, { "README.md": "# Updated\n" });
  git(root, "add", "README.md");
  assert.equal((await preTool(root, "s-docs", 'git commit -m "docs"')).context, "", "docs-only commit stays silent");
  git(root, "reset", "-q", "HEAD", "README.md");

  git(root, "add", "src/app/other.ts", "src/app/other.test.ts");
  assert.equal((await preTool(root, "s-dry", 'git commit --dry-run -m "preview"')).context, "", "--dry-run stays silent");
  assert.equal((await preTool(root, "s-z", "git commit -z")).context, "", "-z stays silent");
  git(root, "reset", "-q", "HEAD");
  git(root, "checkout", "--", "src/app/other.ts");
  rmSync(join(root, "src/app/other.test.ts"));

  // Concluding a merge (MERGE_HEAD present) stays silent even when main changed code + test.
  git(root, "checkout", "-q", "main");
  writeFiles(root, { "src/billing/charge.ts": "export const fee = 2;\n", "src/billing/charge.test.ts": "export const ok = true;\n" });
  git(root, "add", "src/billing/charge.ts", "src/billing/charge.test.ts");
  git(root, "commit", "-q", "-m", "main billing change");
  git(root, "checkout", "-q", "feat-widget");
  git(root, "merge", "--no-commit", "--no-ff", "main");
  assert.equal((await preTool(root, "s-merge", 'git commit -m "merge main"')).context, "", "merge conclusion stays silent");
  git(root, "merge", "--abort");

  // Zero extra git spawns on non-`git commit` commands.
  const counter = countingGit();
  try {
    counter.reset();
    practiceContext(root, "s-speed", toolUseOf({ tool_input: { command: "ls -la" } }, []), "coherence", "main");
    const lsCalls = counter.calls();
    assert.equal(lsCalls.length, 1, `non-commit command spawns only deliveryPractices' single ls-files: ${JSON.stringify(lsCalls)}`);
    assert.match(lsCalls[0]!, /^ls-files\b/);

    counter.reset();
    practiceContext(root, "s-speed", toolUseOf({ tool_input: { command: "git status" } }, []), "coherence", "main");
    const statusCalls = counter.calls();
    assert.equal(statusCalls.length, 1, `git status spawns no revision git calls: ${JSON.stringify(statusCalls)}`);
    assert.match(statusCalls[0]!, /^ls-files\b/);
  } finally {
    counter.restore();
  }
});

test("when: revise handles git commit -a/-am, chained git add && git commit, and --amend on a single-branch repo", async () => {
  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "adopter", language: "typescript" }),
    "src/app/App.spec.md": SPEC,
    "src/app/widget.ts": "export const value = 1;\n",
    "src/app/widget.test.ts": "export const ok = true;\n",
    "src/other/Other.spec.md": "# Other\n\nOther component.\n\n## invariants\n",
  });

  writeFiles(root, {
    "src/app/widget.ts": "export const value = 2;\n",
    "src/app/widget.test.ts": "export const ok = false;\n",
  });
  const dashA = await preTool(root, "s-all", 'git commit -am "fix with -am"');
  assert.match(dashA.context, /revise \(code and test changed together, no record or spec\)/);

  assert.equal((await preTool(root, "s-ma", "git commit -ma")).context, "", "-ma passes 'a' to -m, not --all");

  const chained = await preTool(root, "s-chain", 'git add src/app/widget.ts src/app/widget.test.ts && git commit -m "chained"');
  assert.match(chained.context, /revise \(code and test changed together, no record or spec\)/);

  git(root, "checkout", "--", "src/app/widget.test.ts");
  git(root, "add", "src/app/widget.ts");
  git(root, "commit", "-q", "-m", "change widget");
  writeFiles(root, { "src/app/widget.ts": "export const value = 3;\n" });
  git(root, "add", "src/app/widget.ts");
  assert.equal((await preTool(root, "s-main", 'git commit -m "next commit on main"')).context, "", "normal commit on single-branch main skips branch-repeat check");
  const amend = await preTool(root, "s-amend", 'git commit --amend -m "amend widget"');
  assert.match(amend.context, /revise \(branch code changed again, no record or spec\)/);
});

test("when: revise handles pushed branches (including renamed upstreams), stacked local branches, detached HEAD, git -C worktrees, and Python with custom testDir through runHook", async () => {
  const remote = realpathSync(mkdtempSync(join(tmpdir(), "coherence-revise-remote-")));
  repos.push(remote);
  git(remote, "init", "-q", "--bare", "-b", "main");

  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "py-app", language: "python", testDir: "checks" }),
    "app/App.spec.md": SPEC,
    "app/calc.py": "def calc():\n    return 1\n",
    "app/extra.py": "def extra():\n    return 1\n",
    "checks/calc_check.py": "assert True\n",
  });
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "-u", "origin", "main");

  // Local branch `wip` tracking differently-named remote `origin/me/feat-calc` (pushed == HEAD).
  git(root, "checkout", "-q", "-b", "wip");
  writeFiles(root, { "app/calc.py": "def calc():\n    return 2\n" });
  git(root, "add", "app/calc.py");
  git(root, "commit", "-q", "-m", "feat calc");
  git(root, "push", "-q", "-u", "origin", "wip:me/feat-calc");

  writeFiles(root, { "app/calc.py": "def calc():\n    return 3\n" });
  git(root, "add", "app/calc.py");
  assert.match((await preTool(root, "s-py", 'git commit -m "address PR review"')).context, /revise \(branch code changed again, no record or spec\)/);
  git(root, "reset", "-q", "HEAD", "app/calc.py");
  git(root, "checkout", "--", "app/calc.py");

  // Stacked local branch tracking `wip`: first commit on child stays silent, second edit to same file fires.
  git(root, "checkout", "-q", "-b", "stacked-child", "-t", "wip");
  writeFiles(root, { "app/calc.py": "def calc():\n    return 4\n" });
  git(root, "add", "app/calc.py");
  assert.equal((await preTool(root, "s-stack", 'git commit -m "first commit on child"')).context, "", "first commit on tracked stacked child stays silent");
  git(root, "commit", "-q", "-m", "first commit on child");

  writeFiles(root, { "app/calc.py": "def calc():\n    return 5\n" });
  git(root, "add", "app/calc.py");
  assert.match((await preTool(root, "s-stack", 'git commit -m "revise child"')).context, /revise \(branch code changed again, no record or spec\)/);

  // Detached HEAD ahead of main still fires through runHook.
  git(root, "checkout", "-q", "--detach", "HEAD");
  assert.match((await preTool(root, "s-detach", 'git commit -m "detached fix"')).context, /revise \(branch code changed again, no record or spec\)/);

  // Custom testDir ("checks") + existing Python source file staged together fires through runHook.
  git(root, "reset", "-q", "HEAD", "app/calc.py");
  git(root, "checkout", "--", "app/calc.py");
  writeFiles(root, { "app/extra.py": "def extra():\n    return 2\n", "checks/calc_check.py": "assert 2 == 2\n" });
  git(root, "add", "app/extra.py", "checks/calc_check.py");
  assert.match((await preTool(root, "s-py-pair", 'git commit -m "fix + check"')).context, /revise \(code and test changed together, no record or spec\)/);
  git(root, "reset", "-q", "HEAD");
  git(root, "checkout", "--", "app/extra.py", "checks/calc_check.py");

  // `git -C <other-worktree> commit` routes to the worktree and fires close a defect there.
  const wt = join(mkdtempSync(join(tmpdir(), "coherence-revise-wt-")), "wt");
  repos.push(dirname(wt));
  git(root, "worktree", "add", "-q", "-b", "wt-branch", wt, "main");
  writeFiles(wt, { "app/calc.py": "def calc():\n    return 10\n", "checks/calc_check.py": "assert 10 == 10\n" });
  git(wt, "add", "app/calc.py", "checks/calc_check.py");
  const fromRoot = await preTool(root, "s-wt", `git -C ${wt} commit -m "worktree fix"`);
  assert.match(fromRoot.context, /Practice coherence:src\/journal\/close a defect/);
  assert.match(fromRoot.context, /revise \(code and test changed together, no record or spec\)/);
});

test("PreToolUse and Stop agree on revise closure: Stop reminds until the session enacts or records a decision/defect/resolution", async () => {
  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "adopter", language: "typescript" }),
    "src/app/App.spec.md": SPEC,
    "src/app/widget.ts": "export const value = 1;\n",
    "src/app/widget.test.ts": "export const ok = true;\n",
    "src/other/Other.spec.md": "# Other\n\nOther component.\n\n## invariants\n",
  });
  writeFiles(root, {
    "src/app/widget.ts": "export const value = 2;\n",
    "src/app/widget.test.ts": "export const ok = false;\n",
  });
  git(root, "add", "src/app/widget.ts", "src/app/widget.test.ts");

  // Session 1: fires, reminds at Stop, clears on enactment.
  const fired1 = await preTool(root, "s-stop-enact", 'git commit -m "fix"');
  assert.match(fired1.context, /Practice coherence:src\/journal\/close a defect/);

  const stopBefore = await runHook("SubagentStop", { cwd: root, session_id: "parent", agent_id: "s-stop-enact", hook_event_name: "SubagentStop" }, root);
  assert.equal(stopBefore.exit, 0, "practice reminders at stop are advisory and never refuse");
  assert.match(stopBefore.stdout, /coherence:src\/journal\/close a defect fired \(revise \(code and test changed together, no record or spec\)\) and has no enactment since/);

  assert.equal(
    runJournal(
      root,
      "enact",
      "coherence:src/journal/close a defect",
      "--trigger", "revise (code and test changed together, no record or spec)",
      "--step", "1=skipped:fixture",
      "--step", "2=skipped:fixture",
      "--step", "3=skipped:fixture",
      "--step", "4=skipped:fixture",
      "--step", "5=skipped:fixture",
      "--step", "6=skipped:fixture",
      "--session", "s-stop-enact",
      "--agent", "main",
    ).code,
    0,
  );
  assert.doesNotMatch((await runHook("Stop", { cwd: root, session_id: "s-stop-enact" }, root)).stdout, /has no enactment since/);

  // Session 2: fires, responds with an unrelated scoped decision -> Stop STILL reminds (agrees with PreToolUse);
  // responding with a matching decision clears Stop.
  const fired2 = await preTool(root, "s-stop-decide", 'git commit -m "rename per review"');
  assert.match(fired2.context, /Practice coherence:src\/journal\/close a defect/);
  assert.equal(
    runJournal(root, "decide", "unrelated styling note", "--about", "src/other", "--because", "different component", "--session", "s-stop-decide", "--agent", "main").code,
    0,
  );
  assert.match(
    (await runHook("SubagentStop", { cwd: root, session_id: "parent", agent_id: "s-stop-decide", hook_event_name: "SubagentStop" }, root)).stdout,
    /has no enactment since/,
    "an unrelated --about decision must not clear Stop",
  );
  assert.equal(
    runJournal(root, "decide", "rename widget per review", "--about", "src/app", "--because", "not a defect, style request", "--session", "s-stop-decide", "--agent", "main").code,
    0,
  );
  assert.doesNotMatch((await runHook("Stop", { cwd: root, session_id: "s-stop-decide" }, root)).stdout, /has no enactment since/);
});

test("git reset --soft squash still fires revise, and nested worktrees under .claude/worktrees use their own git index", async () => {
  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "adopter", language: "typescript" }),
    "src/app/App.spec.md": SPEC,
    "src/app/widget.ts": "export const value = 1;\n",
    "src/app/widget.test.ts": "export const ok = true;\n",
    "src/other/Other.spec.md": "# Other\n\nOther component.\n\n## invariants\n",
  });

  // Squash pattern: commit a revision, then `git reset --soft HEAD~1 && git commit -m "squash"` must still fire.
  writeFiles(root, {
    "src/app/widget.ts": "export const value = 2;\n",
    "src/app/widget.test.ts": "export const ok = false;\n",
  });
  git(root, "add", "src/app/widget.ts", "src/app/widget.test.ts");
  git(root, "commit", "-q", "-m", "temp fix");
  const squashClean = await preTool(root, "s-soft-clean", 'git reset --soft HEAD~1 && git commit -m "squash"');
  assert.match(squashClean.context, /revise \(code and test changed together, no record or spec\)/);

  // Staged changes in root must NOT cause false positives inside a nested `.claude/worktrees/sub` checkout.
  writeFiles(root, {
    "src/app/widget.ts": "export const value = 3;\n",
    "src/app/widget.test.ts": "export const ok = true;\n",
  });
  git(root, "add", "src/app/widget.ts", "src/app/widget.test.ts");
  const nestedWt = join(root, ".claude", "worktrees", "sub");
  git(root, "worktree", "add", "-q", "-b", "nested-branch", nestedWt, "main");
  writeFiles(nestedWt, { "src/app/brand-new.ts": "export const fresh = 1;\n" });
  git(nestedWt, "add", "src/app/brand-new.ts");
  const nestedNew = await preTool(root, "s-nested-clean", 'git -C .claude/worktrees/sub commit -m "add brand-new"');
  assert.equal(nestedNew.context, "", "nested worktree adding a new file must not inherit root's staged revision");

  // Revising existing code + test inside the nested worktree fires against the nested worktree itself.
  writeFiles(nestedWt, {
    "src/app/widget.ts": "export const value = 9;\n",
    "src/app/widget.test.ts": "export const ok = true;\n",
  });
  git(nestedWt, "add", "src/app/widget.ts", "src/app/widget.test.ts");
  const nestedRevise = await preTool(root, "s-nested-revise", 'git -C .claude/worktrees/sub commit -m "fix in nested wt"');
  assert.match(nestedRevise.context, /revise \(code and test changed together, no record or spec\)/);
});
