/**
 * Practices delivered through the hook: whole at the moment a trigger fires,
 * one line at orient, and what is owed at the stop.
 *
 * PreToolUse reads the tool use about to happen (the command it runs, the
 * files it writes and the text it adds) against every practice's triggers.
 * A practice fired for the first time this session at this version is
 * delivered whole, steps first and pitfalls after; fired again, one line
 * names it. Each firing is kept under .coherence/practices/<session>.jsonl,
 * transient like the feed cursors, so regulate can name a practice that
 * fired and was never enacted. The hook never blocks the tool: a practice is
 * method, and a refusal would train a session to work around it.
 */

import { readProjectText, spawnSync, within } from "../core/index.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SPEC_SUFFIX, loadSpecModel, projectPractices, type SpecModel } from "../spec/model.ts";
import { PRACTICE_SUFFIX, firedBy, parsePractices, renderPractice, triggerText, type ToolUse } from "../spec/practice.ts";
import { KERNEL_PREFIX, isCoherenceTree, kernelPractices, type ModelPractice } from "../spec/practices.ts";
import { isTestPath, withinFolder } from "../adapters/adapter.ts";
import { configIgnore, underIgnored } from "../adapters/project-files.ts";
import { DEFAULT_TEST_FOLDERS, enforcedLanguageOf, readEnforcementConfig, type EnforcementConfig } from "../enforcement/config.ts";
import { forProject, languageOfFile } from "../plugins/languages.ts";
import { loadJournal } from "../journal/store.ts";
import type { Decision, Defect, Enactment, JournalRecord } from "../journal/record.ts";
import { holdsProject, projectRoot } from "./project.ts";
import { extractGitCommits, gitWorkingDir, shellCommandOf, simpleCommands, type ParsedGitCommit, type SimpleCommand } from "./shell-writes.ts";
import { fileStemOf } from "../core/index.ts";

export const PRACTICES_DIR = join(".coherence", "practices");

/** One firing: which practice, at which version, what fired it, when, and whether it was delivered whole. */
export interface Firing {
  at: string;
  practice: string;
  version: string;
  trigger: string;
  whole: boolean;
  /** The project the firing command ran in, when a cd took it out of the session's own (another worktree, another checkout): its journal holds the enactment. */
  root?: string;
  /** For a `when: revise` firing, the production files and HEAD sha it evaluated so Stop applies the same closure rule as PreToolUse. */
  revise?: { prodFiles: string[]; headSha: string };
}

function firingsFile(root: string, session: string): string {
  return join(root, PRACTICES_DIR, `${fileStemOf(session)}.jsonl`);
}

/** The firings this session has had, oldest first; a torn line is skipped. */
export function firings(root: string, session: string): Firing[] {
  const file = firingsFile(root, session);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line.trim() === "" ? [] : [JSON.parse(line) as Firing];
      } catch {
        return [];
      }
    });
}

function keepFirings(root: string, session: string, fired: readonly Firing[]): void {
  if (fired.length === 0) return;
  mkdirSync(join(root, PRACTICES_DIR), { recursive: true });
  appendFileSync(firingsFile(root, session), fired.map((f) => JSON.stringify(f)).join("\n") + "\n");
}

/** What a tool use offers a trigger, read from the event: the command, the files written, the text added. */
export function toolUseOf(input: Record<string, unknown>, writes: string[]): ToolUse {
  const record = typeof input["tool_input"] === "object" && input["tool_input"] !== null ? (input["tool_input"] as Record<string, unknown>) : {};
  const command = shellCommandOf(record);
  // A command that writes files carries what it writes in its own text (a heredoc's body, a sed replacement), so it counts as text added.
  const texts: string[] = writes.length > 0 && command !== undefined ? [command] : [];
  for (const key of ["new_string", "content", "new_source", "patch", "input"]) {
    const value = record[key];
    if (typeof value === "string") texts.push(value);
  }
  const edits = record["edits"];
  if (Array.isArray(edits)) for (const e of edits) if (typeof e === "object" && e !== null && typeof (e as Record<string, unknown>)["new_string"] === "string") texts.push((e as Record<string, string>)["new_string"]!);
  if (typeof input["tool_input"] === "string") texts.push(input["tool_input"]);
  return { command, ...(command === undefined ? {} : { commands: simpleCommands(command) }), writes, added: texts.join("\n") };
}

/**
 * The tool use split by the project each part acts on: the session's own
 * root takes the writes and every command that runs in it; a command a cd
 * took into another project (a second worktree, another checkout) is read
 * against that project's practices, whose journal is where its enactment
 * will be recorded. Only a cd out of the root asks where it landed, and a
 * command that landed in no Coherence project (no config, no .coherence)
 * fires nothing: no folder that is not a project is ever read for practices.
 */
/** Find a nested git checkout (worktree or sub-repo) strictly inside `root`, without spawning git. */
function nestedCheckoutRoot(root: string, target: string): string | undefined {
  const rootReal = resolve(root);
  let dir = resolve(target);
  while (dir !== rootReal && within(rootReal, dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function useByRoot(root: string, cwd: string, use: ToolUse): Map<string, ToolUse> {
  const home: SimpleCommand[] = [];
  const away = new Map<string, SimpleCommand[]>();
  for (const command of (use.commands ?? []) as SimpleCommand[]) {
    const gitDir = gitWorkingDir(command, cwd);
    const target = gitDir ?? (command.dir === undefined || command.dir === "" ? cwd : resolve(cwd, command.dir));
    const other = within(root, target) ? (nestedCheckoutRoot(root, target) ?? root) : projectRoot(target);
    if (other === root) home.push(command);
    else if (holdsProject(other)) away.set(other, [...(away.get(other) ?? []), command]);
  }
  const out = new Map<string, ToolUse>([[root, use.commands === undefined ? use : { ...use, commands: home }]]);
  for (const [other, commands] of away) out.set(other, { command: use.command, commands, writes: [], added: "" });
  return out;
}

/* ----------------------------------------------------------- revise */

function gitLine(cwd: string, args: readonly string[]): string | undefined {
  const out = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (out.status !== 0) return undefined;
  const trimmed = out.stdout.trim();
  return trimmed === "" ? undefined : trimmed;
}

function gitNullLines(cwd: string, args: readonly string[]): string[] | undefined {
  const out = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (out.status !== 0) return undefined;
  return out.stdout.split("\0").filter((entry) => entry !== "");
}

/** Parse `git diff --name-status -z` output, consuming both old and new paths on renames and copies. */
function gitNameStatus(cwd: string, args: readonly string[]): { status: string; path: string }[] | undefined {
  const out = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (out.status !== 0) return undefined;
  const parts = out.stdout.split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let i = 0; i < parts.length; ) {
    const rawStatus = parts[i];
    if (rawStatus === undefined || rawStatus === "") {
      i += 1;
      continue;
    }
    const kind = rawStatus[0] ?? "";
    if (kind === "R" || kind === "C") {
      const dest = parts[i + 2];
      if (dest !== undefined && dest !== "") entries.push({ status: kind, path: dest });
      i += 3;
    } else {
      const path = parts[i + 1];
      if (path !== undefined && path !== "") entries.push({ status: kind, path });
      i += 2;
    }
  }
  return entries;
}

/** Whether git is concluding a merge, cherry-pick, or revert (works in worktrees via `--git-path`). */
function inGitOperation(root: string): boolean {
  const out = spawnSync("git", ["rev-parse", "--git-path", "MERGE_HEAD", "--git-path", "CHERRY_PICK_HEAD", "--git-path", "REVERT_HEAD"], { cwd: root, encoding: "utf8" });
  if (out.status !== 0) return false;
  return out.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .some((rel) => existsSync(resolve(root, rel)));
}

function pathsForRoot(root: string, cmdDir: string, rawPaths: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of rawPaths) {
    if (raw === "") continue;
    if (raw.startsWith(":")) {
      if (resolve(cmdDir) === resolve(root)) out.push(raw);
      continue;
    }
    const abs = resolve(cmdDir, raw);
    if (!within(root, abs)) continue;
    const rel = relative(root, abs).split(sep).join("/");
    out.push(rel === "" ? "." : rel);
  }
  return out;
}

/**
 * Candidate files (with git diff status) that `commit` is about to record,
 * relative to `root`. Newly added files preserve status `"A"` over later
 * working-tree edits so brand-new features are distinguished from changes to
 * existing files.
 */
function candidateEntriesForCommit(root: string, commit: ParsedGitCommit): Map<string, string> {
  const entries = new Map<string, string>();
  const record = (list: readonly { status: string; path: string }[] | undefined, preserveAdded = false): void => {
    for (const { status, path } of list ?? []) {
      if (preserveAdded && entries.get(path) === "A") continue;
      entries.set(path, status);
    }
  };
  const recordAdded = (list: readonly string[] | undefined): void => {
    for (const path of list ?? []) {
      if (!entries.has(path)) entries.set(path, "A");
    }
  };
  if (!within(root, commit.dir) && !within(commit.dir, root)) return entries;

  const commitPaths = pathsForRoot(root, commit.dir, commit.paths);
  if (commit.paths.length > 0 && !commit.include) {
    if (commitPaths.length > 0) {
      record(gitNameStatus(root, ["diff", "--cached", "--name-status", "-z", "--relative", "--", ...commitPaths]));
      record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative", "--", ...commitPaths]), true);
    }
    return entries;
  }

  if (!commit.indexReset) {
    record(gitNameStatus(root, ["diff", "--cached", "--name-status", "-z", "--relative"]));
    for (const soft of commit.softResetRefs) {
      if (!within(root, soft.dir) && !within(soft.dir, root)) continue;
      record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative", soft.ref, "HEAD"]));
    }
    for (const unstage of commit.unstaged) {
      if (!within(root, unstage.dir) && !within(unstage.dir, root)) continue;
      for (const rel of pathsForRoot(root, unstage.dir, unstage.paths)) {
        for (const existing of [...entries.keys()]) {
          if (withinFolder(existing, rel)) entries.delete(existing);
        }
      }
    }
  }
  if (commit.all) {
    record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative"]), true);
  }
  if (commitPaths.length > 0) {
    record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative", "--", ...commitPaths]), true);
  }
  for (const add of commit.priorAdds) {
    if (!within(root, add.dir) && !within(add.dir, root)) continue;
    const addPaths = pathsForRoot(root, add.dir, add.paths);
    if (add.all || addPaths.includes(".")) {
      record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative"]), true);
      recordAdded(gitNullLines(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
    } else if (add.update) {
      if (addPaths.length > 0) record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative", "--", ...addPaths]), true);
      else record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative"]), true);
    } else if (addPaths.length > 0) {
      record(gitNameStatus(root, ["diff", "--name-status", "-z", "--relative", "--", ...addPaths]), true);
      recordAdded(gitNullLines(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...addPaths]));
    }
  }
  return entries;
}

/**
 * The merge-base between HEAD and this branch's base branch, strictly behind
 * HEAD, or undefined when no earlier branch commits exist. Combines ref lookups
 * into a single `for-each-ref` call, treating a local upstream (`refs/heads/*`)
 * as a stacked parent branch and ignoring a feature branch's own remote copy.
 */
function branchMergeBase(root: string, headSha: string): string | undefined {
  const headRef = gitLine(root, ["symbolic-ref", "-q", "HEAD"]);
  const patterns = ["refs/heads/main", "refs/heads/master", "refs/remotes/*/HEAD", "refs/remotes/*/main", "refs/remotes/*/master"];
  if (headRef !== undefined) patterns.unshift(headRef);
  const refOut = spawnSync("git", ["for-each-ref", "--format=%(refname)\t%(objectname)\t%(symref)\t%(upstream)", ...patterns], { cwd: root, encoding: "utf8" });
  if (refOut.status !== 0) return undefined;

  const refShas = new Map<string, string>();
  const defaultRefs = new Set<string>(["refs/heads/main", "refs/heads/master"]);
  let upstreamFull: string | undefined;

  for (const line of refOut.stdout.split("\n")) {
    if (line === "") continue;
    const [refname, sha, symref, upstream] = line.split("\t");
    if (refname === undefined) continue;
    if (sha !== undefined && sha !== "") refShas.set(refname, sha);
    if (refname === headRef && upstream !== undefined && upstream !== "") upstreamFull = upstream;
    if (refname.startsWith("refs/remotes/") && refname.endsWith("/HEAD") && symref !== undefined && symref !== "") {
      defaultRefs.add(symref);
      const remotePrefix = refname.slice(0, -"/HEAD".length);
      if (symref.startsWith(`${remotePrefix}/`)) {
        defaultRefs.add(`refs/heads/${symref.slice(remotePrefix.length + 1)}`);
      }
    } else if (refname.startsWith("refs/remotes/") && (refname.endsWith("/main") || refname.endsWith("/master"))) {
      defaultRefs.add(refname);
    }
  }

  const candidateShas: string[] = [];
  const addSha = (ref: string): void => {
    if (ref === headRef) return;
    const sha = refShas.get(ref) ?? gitLine(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (sha !== undefined && !candidateShas.includes(sha)) candidateShas.push(sha);
  };

  let hasLocalParent = false;
  if (upstreamFull !== undefined) {
    if (upstreamFull.startsWith("refs/heads/") && upstreamFull !== headRef) {
      hasLocalParent = true;
      addSha(upstreamFull);
    } else if (defaultRefs.has(upstreamFull)) {
      addSha(upstreamFull);
    }
  }

  if (!hasLocalParent) {
    const onDefault = headRef !== undefined && defaultRefs.has(headRef);
    for (const ref of defaultRefs) {
      if (onDefault && ref.startsWith("refs/heads/")) continue;
      addSha(ref);
    }
  }

  const bases: string[] = [];
  for (const refSha of candidateShas) {
    const base = gitLine(root, ["merge-base", "HEAD", refSha]);
    if (base === undefined) continue;
    if (base === headSha) {
      if (hasLocalParent) return undefined;
      continue;
    }
    if (!bases.includes(base)) bases.push(base);
  }
  if (bases.length === 0) return undefined;
  let closest = bases[0]!;
  for (let i = 1; i < bases.length; i += 1) {
    const candidate = bases[i]!;
    if (spawnSync("git", ["merge-base", "--is-ancestor", closest, candidate], { cwd: root, encoding: "utf8" }).status === 0) {
      closest = candidate;
    }
  }
  return closest;
}

function previouslyModifiedOnBranch(root: string, headSha: string, amend: boolean): ReadonlySet<string> {
  const modified = new Set<string>();
  if (amend) {
    for (const f of gitNullLines(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--relative", "--root", "HEAD"]) ?? []) {
      modified.add(f);
    }
  }
  const base = branchMergeBase(root, headSha);
  if (base !== undefined) {
    for (const f of gitNullLines(root, ["diff", "--name-only", "-z", "--relative", base, "HEAD"]) ?? []) {
      modified.add(f);
    }
  }
  return modified;
}

interface GitRevisionCandidate {
  reason: string;
  prodFiles: string[];
  headSha: string;
}

/**
 * Inspect git state for a `git commit` command to see whether it modifies
 * existing production source again (earlier on this branch or alongside a test
 * file) without a governing spec staged. Spawns zero git processes when no
 * `git commit` is present.
 *
 * Note: in languages whose unit tests live inside production source files
 * (such as inline test modules), only tests in separate test files or test
 * folders match the paired-test rule; repeat branch changes still match.
 */
function gitRevisionCandidate(root: string, commands: readonly SimpleCommand[], cwd: string): GitRevisionCandidate | undefined {
  const commits = extractGitCommits(commands, cwd);
  if (commits.length === 0) return undefined;

  // An unborn initial commit or a merge/cherry-pick/revert conclusion is not revising prior work.
  const headSha = gitLine(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (headSha === undefined || inGitOperation(root)) return undefined;

  let config: EnforcementConfig | undefined;
  try {
    config = readEnforcementConfig(root);
  } catch {
    config = undefined;
  }
  const testFolders = config?.testFolders ?? DEFAULT_TEST_FOLDERS;
  const ignored = new Set(configIgnore(root));

  for (const commit of commits) {
    const candidateEntries = candidateEntriesForCommit(root, commit);
    if (candidateEntries.size === 0) continue;

    const stagedSpecDirs: string[] = [];
    const modifiedProdFiles: string[] = [];
    const testFiles: string[] = [];
    forProject(root, () => {
      const isSource = (file: string): boolean => (config !== undefined && enforcedLanguageOf(file, config) !== undefined) || languageOfFile(file) !== undefined;
      for (const [file, status] of candidateEntries) {
        if (file === ".coherence" || file.startsWith(".coherence/")) continue;
        if (underIgnored(file, ignored)) continue;
        if (file.endsWith(SPEC_SUFFIX)) {
          stagedSpecDirs.push(dirname(file));
          continue;
        }
        if (file.endsWith(PRACTICE_SUFFIX)) continue;
        if (!isSource(file)) continue;
        if (isTestPath(file, testFolders)) {
          if (status !== "D") testFiles.push(file);
        } else if (status !== "A" && status !== "D") {
          // Only changes to existing production files count as revisiting code; new files + tests are new work.
          modifiedProdFiles.push(file);
        }
      }
    });
    if (modifiedProdFiles.length === 0) continue;

    // A staged spec closes only the production files inside its component folder.
    const uncoveredProdFiles = modifiedProdFiles.filter((file) => !stagedSpecDirs.some((dir) => withinFolder(file, dir)));
    if (uncoveredProdFiles.length === 0) continue;

    // Existing production code modified alongside a test file (checked before branch history to save git spawns).
    if (testFiles.length > 0) {
      return { reason: "revise (code and test changed together, no record or spec)", prodFiles: uncoveredProdFiles, headSha };
    }
    // Existing production code already changed earlier on this branch (or in HEAD under --amend).
    const earlier = previouslyModifiedOnBranch(root, headSha, commit.amend);
    if (uncoveredProdFiles.some((f) => earlier.has(f))) {
      return { reason: "revise (branch code changed again, no record or spec)", prodFiles: uncoveredProdFiles, headSha };
    }
  }
  return undefined;
}

interface SessionClosure {
  /** True when the session already recorded a defect, decision, or resolution covering this commit's changes. */
  closed: boolean;
  /** Practice ids the session has already enacted at this HEAD. */
  enacted: ReadonlySet<string>;
}

function isUserDecision(r: JournalRecord): r is Decision {
  return r.kind === "decision" && r.classifies === undefined && !r.chose.startsWith("boundaries baseline ");
}

function defectCoversPaths(defect: Defect, prodFiles: readonly string[]): boolean {
  if (defect.files.some((f) => prodFiles.includes(f))) return true;
  if (defect.component !== undefined && prodFiles.some((f) => withinFolder(f, defect.component!))) return true;
  return false;
}

function sessionClosureForCommit(
  root: string,
  session: string | undefined,
  prodFiles: readonly string[],
  headSha: string,
  sinceAt?: string,
): SessionClosure {
  if (session === undefined) return { closed: false, enacted: new Set() };
  let allRecords: JournalRecord[];
  try {
    allRecords = loadJournal(root).records;
  } catch {
    return { closed: false, enacted: new Set() };
  }
  const defectsById = new Map<string, Defect>();
  for (const r of allRecords) {
    if (r.kind === "defect") defectsById.set(r.id, r);
  }
  const mine = allRecords.filter((r) => r.session === session);
  const atThisHead = (r: JournalRecord): boolean => r.commit !== null && headSha.startsWith(r.commit);
  const atOrAfter = (r: JournalRecord): boolean => atThisHead(r) || (sinceAt !== undefined && r.at >= sinceAt);

  const closed = mine.some((r) => {
    if (r.kind === "defect") {
      return r.files.length > 0 || r.component !== undefined ? defectCoversPaths(r, prodFiles) : atOrAfter(r);
    }
    if (r.kind === "resolution") {
      const target = defectsById.get(r.of);
      if (target !== undefined && (target.files.length > 0 || target.component !== undefined)) {
        return defectCoversPaths(target, prodFiles);
      }
      return atOrAfter(r);
    }
    if (isUserDecision(r)) {
      if (!atOrAfter(r)) return false;
      if (r.about !== undefined && r.about.length > 0) {
        return r.about.some((comp) => prodFiles.some((f) => withinFolder(f, comp)));
      }
      return true;
    }
    return false;
  });

  const enacted = new Set(
    mine.filter((r): r is Enactment => r.kind === "enactment" && atOrAfter(r)).map((r) => r.practice),
  );
  return { closed, enacted };
}

interface RevisionMatch {
  reason: string;
  enacted: ReadonlySet<string>;
  prodFiles: string[];
  headSha: string;
}

/** Shared entry point for both `practiceContext` and `detectRevision`. */
function revisionForCommit(root: string, session: string | undefined, commands: readonly SimpleCommand[], cwd: string): RevisionMatch | undefined {
  const candidate = gitRevisionCandidate(root, commands, cwd);
  if (candidate === undefined) return undefined;
  const closure = sessionClosureForCommit(root, session, candidate.prodFiles, candidate.headSha);
  if (closure.closed) return undefined;
  return { reason: candidate.reason, enacted: closure.enacted, prodFiles: candidate.prodFiles, headSha: candidate.headSha };
}

export interface RevisionDetection {
  revising: true;
  reason: string;
}

/**
 * Whether a shell command is a `git commit` changing existing production code
 * again without a governing spec staged or a matching defect, decision,
 * resolution, or enactment recorded in `.coherence/journal/`. Spawns zero git
 * processes for any non-`git commit` command.
 */
export function detectRevision(
  root: string,
  session: string | undefined,
  practiceId: string | undefined,
  command: string | readonly SimpleCommand[],
  cwd: string = root,
): RevisionDetection | undefined {
  let commands: readonly SimpleCommand[];
  if (typeof command === "string") {
    if (!/\bgit\b/.test(command) || !/\bcommit\b/.test(command)) return undefined;
    commands = simpleCommands(command);
  } else {
    commands = command;
  }
  const matched = revisionForCommit(root, session, commands, cwd);
  if (matched === undefined || (practiceId !== undefined && matched.enacted.has(practiceId))) return undefined;
  return { revising: true, reason: matched.reason };
}

export interface PracticeContext {
  text: string;
  /** Keep the firings once the text has reached the host. */
  commit: () => void;
}

/** The practices this tool use fires: each whole on its first firing at its version this session, one line after. */
export function practiceContext(root: string, session: string | undefined, use: ToolUse, cli: string, agent: string, now: () => Date = () => new Date(), cwd: string = root): PracticeContext {
  // A tool use that runs no command and writes nothing can fire no trigger: nothing is read for it.
  if (use.command === undefined && use.writes.length === 0) return { text: "", commit: () => {} };
  const fired: { practice: ModelPractice; trigger: string; at: string; revise?: { prodFiles: string[]; headSha: string } }[] = [];
  for (const [at, part] of useByRoot(root, cwd, use)) {
    let practices: ModelPractice[];
    try {
      practices = deliveryPractices(at);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "COHERENCE_PARSERS_NOT_STARTED") throw error;
      continue;
    }
    let matched: RevisionMatch | undefined;
    if (practices.some((p) => p.triggers.some((t) => t.kind === "revise"))) {
      const partCommands: readonly SimpleCommand[] | undefined =
        part.commands !== undefined
          ? (part.commands as readonly SimpleCommand[])
          : part.command !== undefined && /\bgit\b/.test(part.command) && /\bcommit\b/.test(part.command)
            ? simpleCommands(part.command)
            : undefined;
      if (partCommands !== undefined) matched = revisionForCommit(at, session, partCommands, cwd);
    }
    for (const practice of practices) {
      const effective: ToolUse =
        matched !== undefined && !matched.enacted.has(practice.id)
          ? { ...part, revising: true, reviseReason: matched.reason }
          : part;
      const trigger = firedBy(practice, effective);
      if (trigger !== undefined) {
        const revise =
          matched !== undefined && (trigger === "revise" || trigger.startsWith("revise ("))
            ? { prodFiles: matched.prodFiles, headSha: matched.headSha }
            : undefined;
        fired.push({ practice, trigger, at, ...(revise === undefined ? {} : { revise }) });
      }
    }
  }
  if (fired.length === 0) return { text: "", commit: () => {} };
  const before = session === undefined ? [] : firings(root, session);
  const lines: string[] = [];
  const kept: Firing[] = [];
  for (const { practice, trigger, at, revise } of fired) {
    const delivered = before.some((f) => f.practice === practice.id && f.version === practice.version && f.whole);
    const where = at === root ? "" : ` in ${at}`;
    if (delivered) {
      lines.push(`Practice ${practice.id} applies here (${trigger}${where}); delivered whole earlier this session. Enact it when done.`);
    } else {
      lines.push(`This ${trigger}${where} fires a practice. Follow it, and record it with enact when done${where === "" ? "" : `, run from${where}`}.`, ...renderPractice(practice.id, practice));
      if (session !== undefined) lines.push("Record it:", enactTemplate(practice, cli, session, agent, trigger));
    }
    kept.push({
      at: now().toISOString(),
      practice: practice.id,
      version: practice.version,
      trigger,
      whole: !delivered,
      ...(at === root ? {} : { root: at }),
      ...(revise === undefined ? {} : { revise }),
    });
  }
  return { text: lines.join("\n") + "\n", commit: () => (session === undefined ? undefined : keepFirings(root, session, kept)) };
}

/** Coherence's kernel practice that adopts it, by its path below the kernel prefix. */
const ADOPTION = "src/lifecycle/adopt Coherence";

/**
 * Orient's one line, when it has something only it can say: the practices nothing fires on their own (a trigger of
 * explicit and no other), by name, the project's and Coherence's alike, since no tool use will ever deliver them and a
 * session that is not told of them cannot ask for one. A practice a command, an edit or a defect fires arrives whole
 * when it fires, and the stop says how to record it, so naming those here, or counting Coherence's, told the agent
 * nothing it acted on (2026-11-05). A project with no spec yet is pointed at adopting Coherence instead.
 */
export function practiceOrientText(root: string, cli: string): string {
  let practices: ModelPractice[];
  try {
    practices = projectPractices(root);
  } catch {
    return "";
  }
  if (!hasSpec(root)) return practices.length === 0 ? "" : `Practices: this project has no spec yet. To adopt Coherence here, step by step: ${cli} query practice "adopt Coherence"\n\n`;
  // Coherence's adoption practice has done its work once a spec stands; the project's own practices are all named.
  const asked = practices.filter((p) => p.triggers.length > 0 && p.triggers.every((t) => t.kind === "explicit") && p.id !== `${KERNEL_PREFIX}${ADOPTION}`);
  if (asked.length === 0) return "";
  const names = [...new Set(asked.map((p) => p.id.slice(p.id.lastIndexOf("/") + 1)))];
  return `Practices nothing fires on its own, to ask for by name when the work calls for one (${cli} query practice "<name>"): ${names.join(", ")}\n\n`;
}

/**
 * Regulate's practice lines, advisory: a practice that fired this session and
 * that the session has not enacted since, with the command that records it,
 * and a step enacted done without the evidence it names.
 */
export function practiceStopText(root: string, session: string | undefined, cli: string, agent: string, model?: SpecModel): string {
  if (session === undefined) return "";
  const fired = firings(root, session);
  // An enactment (or, for a revise firing, a defect, decision or resolution) is recorded where its command ran.
  const sessionRecords: JournalRecord[] = [];
  for (const at of new Set([root, ...fired.flatMap((f) => (f.root === undefined ? [] : [f.root]))])) {
    try {
      sessionRecords.push(...loadJournal(at).records.filter((r) => r.session === session));
    } catch {
      // A journal that cannot be read holds no enactment this stop can see.
    }
  }
  const records = sessionRecords.filter((r): r is Enactment => r.kind === "enactment");
  const lines: string[] = [];
  let practices: ModelPractice[] | undefined;
  const owed = new Map<string, Firing>();
  for (const f of fired) {
    if (records.some((e) => e.practice === f.practice && e.at >= f.at)) continue;
    const isRevise = f.trigger === "revise" || f.trigger.startsWith("revise (");
    if (isRevise) {
      if (f.revise !== undefined) {
        // Apply the same closure predicate as PreToolUse so an unrelated decision/defect never clears Stop.
        if (sessionClosureForCommit(f.root ?? root, session, f.revise.prodFiles, f.revise.headSha, f.at).closed) continue;
      } else if (sessionRecords.some((r) => r.at >= f.at && (r.kind === "defect" || r.kind === "resolution" || isUserDecision(r)))) {
        continue;
      }
    }
    if (!owed.has(f.practice)) owed.set(f.practice, f);
  }
  for (const [id, f] of owed) {
    practices ??= (() => {
      try {
        return projectPractices(root, model);
      } catch {
        return [];
      }
    })();
    const steps = practices.find((p) => p.id === id)?.steps.length;
    const where = f.root === undefined ? "" : `, from ${f.root}`;
    lines.push(`Practice ${id} fired (${f.trigger}${where}) and has no enactment since: ${cli} enact "${id}" --trigger "${f.trigger}" --session ${session} --agent ${agent}${steps === undefined ? "" : ` with --step <n>=done|deviated:<why>|skipped:<why> for each of its ${steps} steps`} (${cli} query practice "${id}" prints them).`);
  }
  for (const e of records) {
    e.steps.forEach((step, index) => {
      const outcome = e.results[String(index + 1)];
      if (step.leaves !== undefined && outcome?.result === "done" && (outcome.evidence === undefined || outcome.evidence.trim() === "")) {
        lines.push(`Enactment ${e.id} marks step ${index + 1} of ${e.practice} done without the evidence it names (${step.leaves}): claimed, not shown.`);
      }
    });
  }
  return lines.length === 0 ? "" : `Practices (advisory):\n${lines.join("\n")}`;
}

/**
 * The agent query's practice question: every practice with what fires it, its
 * state and how often it was enacted; or, named, one practice whole, as the
 * hook would deliver it.
 */
export function practiceAnswer(root: string, given: string | undefined): { text: string; code: number } {
  let practices: ModelPractice[];
  try {
    practices = projectPractices(root);
  } catch (error) {
    return { text: `query practice: the practices could not be read (${error instanceof Error ? error.message : String(error)})`, code: 64 };
  }
  if (given === undefined) {
    if (practices.length === 0) return { text: "no practice: a practice file beside a component's spec holds them (scaffold practice)", code: 0 };
    return { text: practices.map((p) => `${p.id}  ${p.state}, version ${p.version}, enacted ${p.enactments}; when ${p.triggers.map(triggerText).join(" | ")}\n  ${p.sentence}`).join("\n"), code: 0 };
  }
  const exact = practices.find((p) => p.id === given) ?? (practices.filter((p) => p.name === given).length === 1 ? practices.find((p) => p.name === given) : undefined);
  if (exact === undefined) return { text: `query practice: no single practice "${given}"; known: ${practices.map((p) => p.id).join("; ")}`, code: 64 };
  return { text: [...renderPractice(exact.id, exact), `  ${exact.state}; enacted ${exact.enactments} time${exact.enactments === 1 ? "" : "s"}`, `  because: ${exact.because ?? ""}`].join("\n"), code: 0 };
}

/** Whether the project declares any component: a spec somewhere under its root. */
function hasSpec(root: string): boolean {
  try {
    return loadSpecModel(root, { runs: false }).components.length > 0;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "COHERENCE_PARSERS_NOT_STARTED") throw error;
    return false;
  }
}

/**
 * The practices a tool use may fire, read the light way the hook can afford
 * before every command and edit: git lists the practice files alone, each is
 * kept only beside its spec of the same stem and outside every ignored
 * folder, and is parsed; the kernel practices join in an adopter. No spec
 * model, no journal: delivery needs a practice's triggers, steps and version,
 * never its state, and the spec check is what holds the pairing and the
 * evidence. Outside git, the spec model's own reading stands in.
 */
export function deliveryPractices(root: string): ModelPractice[] {
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", `:(glob)**/*${PRACTICE_SUFFIX}`], { cwd: root, encoding: "utf8" });
  if (listed.status !== 0) return projectPractices(root);
  const skip = new Set(configIgnore(root));
  const out: ModelPractice[] = [];
  for (const rel of listed.stdout.split("\0").filter((f) => f !== "" && !underIgnored(f, skip)).sort()) {
    const path = join(root, rel);
    const stem = basename(rel).slice(0, -PRACTICE_SUFFIX.length);
    const folder = dirname(rel) === "." ? "." : dirname(rel);
    if (!existsSync(path) || !existsSync(join(root, folder, `${stem}.spec.md`))) continue;
    for (const practice of parsePractices(readProjectText(path, "practice"), rel).practices) {
      out.push({ ...practice, id: `${folder}/${practice.name}`, component: folder, file: rel, state: "candidate", enactments: 0 });
    }
  }
  return isCoherenceTree(root) ? out : [...out, ...kernelPractices()];
}

/** The command that enacts a practice, one --step line per step, for a session to fill in. */
function enactTemplate(practice: ModelPractice, cli: string, session: string, agent: string, trigger?: string): string {
  return [
    `${cli} enact "${practice.id}"${trigger === undefined ? "" : ` --trigger "${trigger}"`} --session ${session} --agent ${agent}`,
    ...practice.steps.map((step) => `  --step ${step.n}=done${step.leaves === undefined ? "" : `:"<the evidence: ${step.leaves}>"`}`),
  ].join(" \\\n") + "\n  (a step not done as written: --step <n>=deviated:<why> or --step <n>=skipped:<why>)";
}
