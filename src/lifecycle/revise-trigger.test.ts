/**
 * The `when: revise` practice trigger: fires on PreToolUse `git commit` when
 * revising production code without closure recorded yet (branch revision or
 * code + test staged together, no staged spec, no session defect/decision/
 * resolution/enactment), and spawns zero git processes for revision checks on
 * non-commit commands.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { countingGit } from "../adapters/git-count-fixture.ts";
import type { Io } from "../core/index.ts";
import { journalVerbs } from "../journal/cli.ts";
import { runHook } from "./hook.ts";
import { detectRevision, practiceContext, toolUseOf } from "./practice-delivery.ts";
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

function makeRepo(files: Record<string, string>, branch = "main"): string {
  const root = mkdtempSync(join(tmpdir(), "coherence-revise-"));
  repos.push(root);
  git(root, "init", "-q", "-b", branch);
  writeFiles(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "seed");
  return root;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

function runJournal(root: string, ...argv: string[]): { code: number; out: string[]; err: string[] } {
  const [verb, ...rest] = argv;
  const result = { code: 0, out: [] as string[], err: [] as string[] };
  const io: Io = { cwd: root, now: () => new Date(), out: (l) => result.out.push(l), err: (l) => result.err.push(l) };
  result.code = journalVerbs[verb!]!(rest, io);
  return result;
}

async function preTool(root: string, session: string, command: string): Promise<{ exit: number; context: string }> {
  const res = await runHook("PreToolUse", { cwd: root, session_id: session, tool_name: "Bash", tool_input: { command } }, root);
  res.commit?.();
  const context = res.stdout === "" ? "" : ((JSON.parse(res.stdout).hookSpecificOutput?.additionalContext as string | undefined) ?? "");
  return { exit: res.exit, context };
}

test("when: revise fires on git commit for staged branch revisions and staged code + test without closure, stays silent with closure or non-code commits, and spawns no git revision checks on non-commit commands", async () => {
  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "adopter", language: "typescript" }),
    "src/app/App.spec.md": SPEC,
    "src/app/widget.ts": "export const value = 1;\n",
    "src/app/other.ts": "export const other = 1;\n",
    "README.md": "# Adopter\n",
  });

  // Start a feature branch and commit an initial change to widget.ts.
  git(root, "checkout", "-q", "-b", "feat-widget");
  writeFiles(root, { "src/app/widget.ts": "export const value = 2;\n" });
  git(root, "add", "src/app/widget.ts");
  git(root, "commit", "-q", "-m", "initial widget change");

  // 1. Condition 2(a): Revising widget.ts again on the same branch without closure fires close a defect.
  writeFiles(root, { "src/app/widget.ts": "export const value = 3;\n" });
  git(root, "add", "src/app/widget.ts");
  const branchRev = await preTool(root, "s-branch", 'git commit -m "fix review feedback"');
  assert.equal(branchRev.exit, 0);
  assert.match(branchRev.context, /revise \(staged branch revision without closure\)/);
  assert.match(branchRev.context, /Practice coherence:src\/journal\/close a defect/);

  // Second firing in the same session delivers the one-line reminder, not the whole practice.
  const again = await preTool(root, "s-branch", 'git commit -m "fix review feedback"');
  assert.match(again.context, /delivered whole earlier this session/);

  // 2. Stays silent when a *.spec.md file is staged alongside the revision.
  writeFiles(root, { "src/app/App.spec.md": `${SPEC}\n<!-- noted -->\n` });
  git(root, "add", "src/app/App.spec.md");
  const withSpec = await preTool(root, "s-spec", 'git commit -m "fix with spec"');
  assert.equal(withSpec.context, "", "a staged spec counts as closure");
  git(root, "reset", "-q", "HEAD", "src/app/App.spec.md");
  git(root, "checkout", "--", "src/app/App.spec.md");

  // 3. Stays silent when the session recorded a defect, decision, resolution, or enactment of close a defect.
  const decided = runJournal(root, "decide", "keep value 3", "--because", "review asked", "--session", "s-dec", "--agent", "main");
  assert.equal(decided.code, 0, decided.err.join("\n"));
  assert.equal((await preTool(root, "s-dec", 'git commit -m "fix"')).context, "", "a session decision suppresses revise");

  const defected = runJournal(root, "defect", "widget returned 2", "--evidence", "review", "--file", "src/app/widget.ts", "--session", "s-def", "--agent", "main");
  assert.equal(defected.code, 0, defected.err.join("\n"));
  assert.equal((await preTool(root, "s-def", 'git commit -m "fix"')).context, "", "a session defect suppresses revise");

  const defectId = defected.out[0]!.split(/\s+/)[0]!;
  const resolved = runJournal(root, "resolved", defectId, "--because", "fixed instance", "--decision", decided.out[0]!.split(/\s+/)[0]!, "--session", "s-res", "--agent", "main");
  assert.equal(resolved.code, 0, resolved.err.join("\n"));
  assert.equal((await preTool(root, "s-res", 'git commit -m "fix"')).context, "", "a session resolution suppresses revise");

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
  assert.equal((await preTool(root, "s-enact", 'git commit -m "fix"')).context, "", "an enactment of the practice suppresses revise");

  // Unstage widget.ts before testing non-revision and 2(b) cases.
  git(root, "reset", "-q", "HEAD", "src/app/widget.ts");
  git(root, "checkout", "--", "src/app/widget.ts");

  // 4. Stays silent on a first-time edit to an unrelated production file with no test file.
  writeFiles(root, { "src/app/other.ts": "export const other = 2;\n" });
  git(root, "add", "src/app/other.ts");
  assert.equal((await preTool(root, "s-fresh", 'git commit -m "touch other"')).context, "", "a file not modified earlier on branch without a test is not a revision");

  // 5. Condition 2(b): Staging production code + test file together fires close a defect.
  writeFiles(root, { "src/app/other.test.ts": "export const t = 1;\n" });
  git(root, "add", "src/app/other.test.ts");
  const codeAndTest = await preTool(root, "s-pair", 'git commit -m "add regression test"');
  assert.equal(codeAndTest.exit, 0);
  assert.match(codeAndTest.context, /revise \(staged code \+ test without closure\)/);
  assert.match(codeAndTest.context, /Practice coherence:src\/journal\/close a defect/);

  // 6. Stays silent on test-only, docs-only, and --dry-run commits.
  git(root, "reset", "-q", "HEAD", "src/app/other.ts");
  assert.equal((await preTool(root, "s-test-only", 'git commit -m "test only"')).context, "", "test-only commit stays silent");
  git(root, "reset", "-q", "HEAD", "src/app/other.test.ts");

  writeFiles(root, { "README.md": "# Updated\n" });
  git(root, "add", "README.md");
  assert.equal((await preTool(root, "s-docs", 'git commit -m "docs"')).context, "", "docs-only commit stays silent");
  git(root, "reset", "-q", "HEAD", "README.md");

  // Re-stage code + test and verify --dry-run stays silent.
  git(root, "add", "src/app/other.ts", "src/app/other.test.ts");
  assert.equal((await preTool(root, "s-dry", 'git commit --dry-run -m "preview"')).context, "", "--dry-run does not commit");
  git(root, "reset", "-q", "HEAD");
  git(root, "checkout", "--", "src/app/other.ts");

  // 7. Zero extra git spawns on non-`git commit` commands.
  const counter = countingGit();
  try {
    counter.reset();
    practiceContext(root, "s-speed", toolUseOf({ tool_input: { command: "ls -la" } }, []), "coherence", "main");
    const lsCalls = counter.calls();
    assert.equal(lsCalls.length, 1, `non-commit command spawns only deliveryPractices' single ls-files, never revision git calls: ${JSON.stringify(lsCalls)}`);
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
  });

  // Single branch (main), no separate base branch: tracked modifications to code + test via `git commit -am`.
  writeFiles(root, {
    "src/app/widget.ts": "export const value = 2;\n",
    "src/app/widget.test.ts": "export const ok = false;\n",
  });
  const dashA = await preTool(root, "s-all", 'git commit -am "fix with -am"');
  assert.match(dashA.context, /revise \(staged code \+ test without closure\)/);

  // `-ma` is `-m "a"` (message is "a"), NOT `-a`: with nothing staged, it must stay silent!
  assert.equal((await preTool(root, "s-ma", "git commit -ma")).context, "", "-ma passes 'a' to -m, not --all");

  // Chained `git add ... && git commit` before staging has happened on disk.
  const chained = await preTool(root, "s-chain", 'git add src/app/widget.ts src/app/widget.test.ts && git commit -m "chained"');
  assert.match(chained.context, /revise \(staged code \+ test without closure\)/);

  // Commit widget.ts alone on main, then amend widget.ts again -> --amend checks HEAD.
  git(root, "checkout", "--", "src/app/widget.test.ts");
  git(root, "add", "src/app/widget.ts");
  git(root, "commit", "-q", "-m", "change widget");
  writeFiles(root, { "src/app/widget.ts": "export const value = 3;\n" });
  git(root, "add", "src/app/widget.ts");
  // On main with no separate base branch, a normal commit to widget.ts skips (a) cleanly without false-positive firing.
  assert.equal((await preTool(root, "s-main", 'git commit -m "next commit on main"')).context, "", "normal commit on single-branch main skips (a)");
  // With --amend, revising a file touched in HEAD fires (a).
  const amend = await preTool(root, "s-amend", 'git commit --amend -m "amend widget"');
  assert.match(amend.context, /revise \(staged branch revision without closure\)/);
});

test("when: revise handles pushed feature branches (origin/<branch>), stacked branches tracking a parent, detached HEAD, and non-TypeScript languages with custom testDirs", async () => {
  // Bare remote + clone to exercise origin/main and origin/<feature>.
  const remote = mkdtempSync(join(tmpdir(), "coherence-revise-remote-"));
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

  // Feature branch pushed to origin/feat-calc (so @{upstream} === HEAD).
  git(root, "checkout", "-q", "-b", "feat-calc");
  writeFiles(root, { "app/calc.py": "def calc():\n    return 2\n" });
  git(root, "add", "app/calc.py");
  git(root, "commit", "-q", "-m", "feat calc");
  git(root, "push", "-q", "-u", "origin", "feat-calc");

  // Revising app/calc.py after push must still see merge-base with main, not empty diff against origin/feat-calc.
  writeFiles(root, { "app/calc.py": "def calc():\n    return 3\n" });
  git(root, "add", "app/calc.py");
  const pushedRev = detectRevision(root, "s-py", "coherence:src/journal/close a defect", 'git commit -m "address PR review"');
  assert.deepEqual(pushedRev, { revising: true, reason: "revise (staged branch revision without closure)" });
  git(root, "reset", "-q", "HEAD", "app/calc.py");
  git(root, "checkout", "--", "app/calc.py");

  // Stacked branch tracking feat-calc: first commit touching app/calc.py has 0 commits above feat-calc -> silent on (a).
  git(root, "checkout", "-q", "-b", "stacked-child", "-t", "feat-calc");
  writeFiles(root, { "app/calc.py": "def calc():\n    return 4\n" });
  git(root, "add", "app/calc.py");
  assert.equal(detectRevision(root, "s-stack", undefined, 'git commit -m "first commit on child"'), undefined, "first commit on a tracked stacked branch is not a revision of child");
  git(root, "commit", "-q", "-m", "first commit on child");

  // Second commit on stacked-child revising app/calc.py -> fires!
  writeFiles(root, { "app/calc.py": "def calc():\n    return 5\n" });
  git(root, "add", "app/calc.py");
  assert.deepEqual(detectRevision(root, "s-stack", undefined, 'git commit -m "revise child"'), {
    revising: true,
    reason: "revise (staged branch revision without closure)",
  });

  // Detached HEAD ahead of main still sees branch revisions cleanly.
  git(root, "checkout", "-q", "--detach", "HEAD");
  assert.deepEqual(detectRevision(root, "s-detach", undefined, 'git commit -m "detached fix"'), {
    revising: true,
    reason: "revise (staged branch revision without closure)",
  });

  // Custom testDir ("checks") + Python source file staged together fires 2(b).
  git(root, "reset", "-q", "HEAD", "app/calc.py");
  git(root, "checkout", "--", "app/calc.py");
  writeFiles(root, { "app/extra.py": "def extra():\n    return 2\n", "checks/calc_check.py": "assert 2 == 2\n" });
  git(root, "add", "app/extra.py", "checks/calc_check.py");
  assert.deepEqual(detectRevision(root, "s-py-pair", undefined, 'git commit -m "fix + check"'), {
    revising: true,
    reason: "revise (staged code + test without closure)",
  });
});

test("when: revise firing is remembered at Stop as advisory until enacted", async () => {
  const root = makeRepo({
    "coherence.config.json": JSON.stringify({ name: "adopter", language: "typescript" }),
    "src/app/App.spec.md": SPEC,
    "src/app/widget.ts": "export const value = 1;\n",
    "src/app/widget.test.ts": "export const ok = true;\n",
  });
  writeFiles(root, {
    "src/app/widget.ts": "export const value = 2;\n",
    "src/app/widget.test.ts": "export const ok = false;\n",
  });
  git(root, "add", "src/app/widget.ts", "src/app/widget.test.ts");
  const fired = await preTool(root, "s-stop", 'git commit -m "fix"');
  assert.match(fired.context, /Practice coherence:src\/journal\/close a defect/);

  const stopBefore = await runHook("SubagentStop", { cwd: root, session_id: "parent", agent_id: "s-stop", hook_event_name: "SubagentStop" }, root);
  assert.equal(stopBefore.exit, 0, "practice reminders at stop are advisory and never refuse");
  assert.match(stopBefore.stdout, /coherence:src\/journal\/close a defect fired \(revise \(staged code \+ test without closure\)\) and has no enactment since/);

  const enacted = runJournal(
    root,
    "enact",
    "coherence:src/journal/close a defect",
    "--trigger", "revise (staged code + test without closure)",
    "--step", "1=skipped:fixture",
    "--step", "2=skipped:fixture",
    "--step", "3=skipped:fixture",
    "--step", "4=skipped:fixture",
    "--step", "5=skipped:fixture",
    "--step", "6=skipped:fixture",
    "--session", "s-stop",
    "--agent", "main",
  );
  assert.equal(enacted.code, 0, enacted.err.join("\n"));

  const stopAfter = await runHook("Stop", { cwd: root, session_id: "s-stop" }, root);
  assert.doesNotMatch(stopAfter.stdout, /has no enactment since/);
});
