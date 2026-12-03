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

import { readProjectText, spawnSync } from "../core/index.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SPEC_SUFFIX, loadSpecModel, projectPractices, type SpecModel } from "../spec/model.ts";
import { PRACTICE_SUFFIX, firedBy, parsePractices, renderPractice, triggerText, type ToolUse } from "../spec/practice.ts";
import { KERNEL_PREFIX, isCoherenceTree, kernelPractices, type ModelPractice } from "../spec/practices.ts";
import { isTestPath } from "../adapters/adapter.ts";
import { configIgnore, underIgnored } from "../adapters/project-files.ts";
import { DEFAULT_TEST_FOLDERS, enforcedLanguageOf, readEnforcementConfig, type EnforcementConfig } from "../enforcement/config.ts";
import { forProject, languageOfFile } from "../plugins/languages.ts";
import { loadJournal } from "../journal/store.ts";
import type { Enactment, JournalRecord } from "../journal/record.ts";
import { holdsProject, projectRoot, within } from "./project.ts";
import { shellCommandOf, simpleCommands, type SimpleCommand } from "./shell-writes.ts";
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
function useByRoot(root: string, cwd: string, use: ToolUse): Map<string, ToolUse> {
  const home: SimpleCommand[] = [];
  const away = new Map<string, SimpleCommand[]>();
  for (const command of (use.commands ?? []) as SimpleCommand[]) {
    const target = command.dir === undefined || command.dir === "" ? undefined : resolve(cwd, command.dir);
    const other = target === undefined || within(root, target) ? root : projectRoot(target);
    if (other === root) home.push(command);
    else if (holdsProject(other)) away.set(other, [...(away.get(other) ?? []), command]);
  }
  const out = new Map<string, ToolUse>([[root, use.commands === undefined ? use : { ...use, commands: home }]]);
  for (const [other, commands] of away) out.set(other, { command: use.command, commands, writes: [], added: "" });
  return out;
}

/* ----------------------------------------------------------- revise */

/** Global git options before the subcommand that consume the next word as their value. */
const GIT_GLOBAL_VALUED: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--list-cmds",
]);

/** `git commit` long options that require the next word when written without `=`. */
const COMMIT_LONG_VALUED: ReadonlySet<string> = new Set([
  "--message",
  "--file",
  "--reuse-message",
  "--reedit-message",
  "--fixup",
  "--squash",
  "--template",
  "--author",
  "--date",
  "--cleanup",
  "--trailer",
  "--pathspec-from-file",
]);

/** `git commit` short options that consume the rest of the cluster or the next word. */
const COMMIT_SHORT_VALUED = "mFCct";

/** `git commit` flags that inspect without creating a commit. */
const COMMIT_NOOP_FLAGS: ReadonlySet<string> = new Set(["--dry-run", "--short", "--porcelain", "--long", "-h", "--help", "--version"]);

interface ParsedGitCommand {
  subcommand: string;
  args: string[];
  /** Effective working directory after applying any `-C <dir>` flags onto `baseDir`. */
  dir: string;
}

interface ParsedGitAdd {
  dir: string;
  all: boolean;
  update: boolean;
  paths: string[];
}

interface ParsedGitCommit {
  dir: string;
  all: boolean;
  amend: boolean;
  include: boolean;
  paths: string[];
  /** `git add` commands appearing earlier in the same shell call (cleared by `git reset`). */
  priorAdds: ParsedGitAdd[];
}

function parseGitCommand(cmd: SimpleCommand, cwd: string): ParsedGitCommand | undefined {
  const words = cmd.words;
  let start = 0;
  while (start < words.length && (/^[A-Za-z_]\w*=/.test(words[start]!) || ["sudo", "command", "nohup", "time", "env"].includes(words[start]!))) start += 1;
  const program = words[start];
  if (program === undefined || program.split("/").at(-1) !== "git") return undefined;
  let dir = cmd.dir === undefined || cmd.dir === "" ? cwd : resolve(cwd, cmd.dir);
  let i = start + 1;
  while (i < words.length) {
    const word = words[i]!;
    if (word === "--") {
      i += 1;
      break;
    }
    if (!word.startsWith("-")) break;
    if (word === "-C") {
      const next = words[i + 1];
      if (next !== undefined) dir = resolve(dir, next);
      i += 2;
      continue;
    }
    if (word.startsWith("-C") && word.length > 2) {
      dir = resolve(dir, word.slice(2));
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUED.has(word)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  const subcommand = words[i];
  if (subcommand === undefined) return undefined;
  return { subcommand, args: words.slice(i + 1), dir };
}

function parseGitCommitArgs(dir: string, args: readonly string[], priorAdds: ParsedGitAdd[]): ParsedGitCommit | undefined {
  let all = false;
  let amend = false;
  let include = false;
  let ended = false;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (ended) {
      paths.push(word);
      continue;
    }
    if (word === "--") {
      ended = true;
      continue;
    }
    if (COMMIT_NOOP_FLAGS.has(word)) return undefined;
    if (word === "--all") {
      all = true;
      continue;
    }
    if (word === "--amend") {
      amend = true;
      continue;
    }
    if (word === "--include") {
      include = true;
      continue;
    }
    if (word === "--only") {
      include = false;
      continue;
    }
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      if (eq === -1 && COMMIT_LONG_VALUED.has(word)) i += 1;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      for (let k = 1; k < word.length; k += 1) {
        const ch = word[k]!;
        if (ch === "h") return undefined;
        if (ch === "a") all = true;
        else if (ch === "i") include = true;
        else if (ch === "o") include = false;
        else if (COMMIT_SHORT_VALUED.includes(ch)) {
          if (k === word.length - 1) i += 1;
          break;
        } else if (ch === "S" || ch === "u") {
          // Optional inline value (-S<keyid>, -uno): never consumes next word, but stops cluster scan.
          if (k < word.length - 1) break;
        }
      }
      continue;
    }
    paths.push(word);
  }
  return { dir, all, amend, include, paths, priorAdds: [...priorAdds] };
}

function parseGitAddArgs(dir: string, args: readonly string[]): ParsedGitAdd | undefined {
  let all = false;
  let update = false;
  let ended = false;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (ended) {
      paths.push(word);
      continue;
    }
    if (word === "--") {
      ended = true;
      continue;
    }
    if (word === "--dry-run" || word === "-n" || word === "-h" || word === "--help") return undefined;
    if (word === "--all" || word === "--no-ignore-removal") {
      all = true;
      continue;
    }
    if (word === "--update") {
      update = true;
      continue;
    }
    if (word.startsWith("--")) {
      if (word === "--pathspec-from-file" || word === "--chmod") i += 1;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      for (let k = 1; k < word.length; k += 1) {
        const ch = word[k]!;
        if (ch === "n" || ch === "h") return undefined;
        if (ch === "A") all = true;
        else if (ch === "u") update = true;
      }
      continue;
    }
    paths.push(word);
  }
  return { dir, all, update, paths };
}

function extractGitCommits(commands: readonly SimpleCommand[], cwd: string): ParsedGitCommit[] {
  const commits: ParsedGitCommit[] = [];
  let priorAdds: ParsedGitAdd[] = [];
  for (const cmd of commands) {
    const parsed = parseGitCommand(cmd, cwd);
    if (parsed === undefined) continue;
    if (parsed.subcommand === "add") {
      const add = parseGitAddArgs(parsed.dir, parsed.args);
      if (add !== undefined) priorAdds.push(add);
    } else if (parsed.subcommand === "reset") {
      priorAdds = [];
    } else if (parsed.subcommand === "commit") {
      const commit = parseGitCommitArgs(parsed.dir, parsed.args, priorAdds);
      if (commit !== undefined) commits.push(commit);
    }
  }
  return commits;
}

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

function candidateFilesForCommit(root: string, commit: ParsedGitCommit): Set<string> {
  const files = new Set<string>();
  const addAll = (list: string[] | undefined): void => {
    for (const f of list ?? []) files.add(f);
  };
  if (!within(root, commit.dir) && !within(commit.dir, root)) return files;

  const commitPaths = pathsForRoot(root, commit.dir, commit.paths);
  if (commit.paths.length > 0 && !commit.include) {
    if (commitPaths.length > 0) {
      addAll(gitNullLines(root, ["diff", "--cached", "--name-only", "-z", "--relative", "--", ...commitPaths]));
      addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative", "--", ...commitPaths]));
    }
    return files;
  }

  addAll(gitNullLines(root, ["diff", "--cached", "--name-only", "-z", "--relative"]));
  if (commit.all) {
    addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative"]));
  }
  if (commitPaths.length > 0) {
    addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative", "--", ...commitPaths]));
  }
  for (const add of commit.priorAdds) {
    if (!within(root, add.dir) && !within(add.dir, root)) continue;
    const addPaths = pathsForRoot(root, add.dir, add.paths);
    if (add.all || addPaths.includes(".")) {
      addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative"]));
      addAll(gitNullLines(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
    } else if (add.update) {
      if (addPaths.length > 0) addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative", "--", ...addPaths]));
      else addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative"]));
    } else if (addPaths.length > 0) {
      addAll(gitNullLines(root, ["diff", "--name-only", "-z", "--relative", "--", ...addPaths]));
      addAll(gitNullLines(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...addPaths]));
    }
  }
  return files;
}

/**
 * The merge-base between HEAD and this branch's upstream or default base branch,
 * strictly behind HEAD, or undefined when no earlier branch commits exist.
 */
function branchMergeBase(root: string, headSha: string): string | undefined {
  const currentBranch = gitLine(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const originHead = gitLine(root, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
  const defaultNames = new Set<string>(["main", "master"]);
  if (originHead !== undefined) {
    const slash = originHead.indexOf("/");
    if (slash !== -1) defaultNames.add(originHead.slice(slash + 1));
  }

  const candidates: string[] = [];
  const upstream = gitLine(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  let hasDedicatedUpstream = false;
  if (upstream !== undefined) {
    // A feature branch tracking its own remote copy (origin/<branch>) is not the branch's fork point.
    const isSameFeatureRemote = currentBranch !== undefined && !defaultNames.has(currentBranch) && upstream.endsWith(`/${currentBranch}`);
    if (!isSameFeatureRemote) {
      candidates.push(upstream);
      if (currentBranch !== undefined && upstream !== currentBranch && !upstream.endsWith(`/${currentBranch}`)) {
        hasDedicatedUpstream = true;
      }
    }
  }
  if (!hasDedicatedUpstream) {
    for (const ref of [originHead, "origin/main", "origin/master", "main", "master"]) {
      if (ref === undefined || ref === currentBranch) continue;
      if (!candidates.includes(ref)) candidates.push(ref);
    }
  }

  const seenRefShas = new Set<string>();
  const bases: string[] = [];
  for (const ref of candidates) {
    const refSha = gitLine(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (refSha === undefined || seenRefShas.has(refSha)) continue;
    seenRefShas.add(refSha);
    const base = gitLine(root, ["merge-base", "HEAD", refSha]);
    if (base === undefined) continue;
    if (base === headSha) {
      if (hasDedicatedUpstream) return undefined;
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

function previouslyModifiedOnBranch(root: string, amend: boolean): ReadonlySet<string> {
  const head = gitLine(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (head === undefined) return new Set();
  const modified = new Set<string>();
  if (amend) {
    for (const f of gitNullLines(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--relative", "--root", "HEAD"]) ?? []) {
      modified.add(f);
    }
  }
  const base = branchMergeBase(root, head);
  if (base !== undefined) {
    for (const f of gitNullLines(root, ["diff", "--name-only", "-z", "--relative", base, "HEAD"]) ?? []) {
      modified.add(f);
    }
  }
  return modified;
}

/**
 * Inspect git state for a `git commit` command to see whether it stages a
 * revision of production source without a staged spec: returns a factual
 * trigger reason when conditions 1, 2(a or b), and no-staged-spec hold, or
 * undefined otherwise. Spawns zero git processes when no `git commit` is present.
 */
function gitRevisionReason(root: string, commands: readonly SimpleCommand[], cwd: string): string | undefined {
  const commits = extractGitCommits(commands, cwd);
  if (commits.length === 0) return undefined;

  let config: EnforcementConfig | undefined;
  try {
    config = readEnforcementConfig(root);
  } catch {
    config = undefined;
  }
  const testFolders = config?.testFolders ?? DEFAULT_TEST_FOLDERS;
  const ignored = new Set(configIgnore(root));

  for (const commit of commits) {
    const candidateFiles = candidateFilesForCommit(root, commit);
    if (candidateFiles.size === 0) continue;
    // Condition 3(a): a staged *.spec.md file counts as closure in the commit itself.
    if ([...candidateFiles].some((f) => f.endsWith(SPEC_SUFFIX))) continue;

    const prodFiles: string[] = [];
    const testFiles: string[] = [];
    forProject(root, () => {
      const isSource = (file: string): boolean => (config !== undefined && enforcedLanguageOf(file, config) !== undefined) || languageOfFile(file) !== undefined;
      for (const file of candidateFiles) {
        if (file === ".coherence" || file.startsWith(".coherence/")) continue;
        if (file.endsWith(SPEC_SUFFIX) || file.endsWith(PRACTICE_SUFFIX)) continue;
        if (underIgnored(file, ignored)) continue;
        if (!isSource(file)) continue;
        if (isTestPath(file, testFolders)) testFiles.push(file);
        else prodFiles.push(file);
      }
    });
    // Condition 1: at least one production source file.
    if (prodFiles.length === 0) continue;
    // Condition 2(b): production source + test file staged together (checked first to save git spawns).
    if (testFiles.length > 0) return "revise (staged code + test without closure)";
    // Condition 2(a): staged production source file already modified earlier on this branch (or in HEAD on --amend).
    const earlier = previouslyModifiedOnBranch(root, commit.amend);
    if (prodFiles.some((f) => earlier.has(f))) return "revise (staged branch revision without closure)";
  }
  return undefined;
}

interface SessionClosure {
  /** True when the session already recorded a defect, decision, or resolution. */
  closed: boolean;
  /** Practice ids the session has already enacted. */
  enacted: ReadonlySet<string>;
}

function sessionClosure(root: string, session: string | undefined): SessionClosure {
  if (session === undefined) return { closed: false, enacted: new Set() };
  let records: JournalRecord[];
  try {
    records = loadJournal(root).records.filter((r) => r.session === session);
  } catch {
    return { closed: false, enacted: new Set() };
  }
  const closed = records.some((r) => r.kind === "defect" || r.kind === "decision" || r.kind === "resolution");
  const enacted = new Set(records.filter((r): r is Enactment => r.kind === "enactment").map((r) => r.practice));
  return { closed, enacted };
}

export interface RevisionDetection {
  revising: true;
  reason: string;
}

/**
 * Whether a shell command is a `git commit` revising production source without
 * closure recorded yet (no staged spec, and no session defect/decision/resolution
 * or enactment of `practiceId` in `.coherence/journal/`). Spawns zero git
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
  const reason = gitRevisionReason(root, commands, cwd);
  if (reason === undefined) return undefined;
  const closure = sessionClosure(root, session);
  if (closure.closed || (practiceId !== undefined && closure.enacted.has(practiceId))) return undefined;
  return { revising: true, reason };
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
  const fired: { practice: ModelPractice; trigger: string; at: string }[] = [];
  for (const [at, part] of useByRoot(root, cwd, use)) {
    let practices: ModelPractice[];
    try {
      practices = deliveryPractices(at);
    } catch {
      continue;
    }
    // Check `when: revise` only when a practice uses it and the tool use runs a `git commit`.
    let reviseReason: string | undefined;
    let closure: SessionClosure | undefined;
    if (part.revising !== true && practices.some((p) => p.triggers.some((t) => t.kind === "revise"))) {
      const partCommands: readonly SimpleCommand[] | undefined =
        part.commands !== undefined
          ? (part.commands as readonly SimpleCommand[])
          : part.command !== undefined && /\bgit\b/.test(part.command) && /\bcommit\b/.test(part.command)
            ? simpleCommands(part.command)
            : undefined;
      if (partCommands !== undefined) {
        reviseReason = gitRevisionReason(at, partCommands, cwd);
        if (reviseReason !== undefined) {
          closure = sessionClosure(at, session);
          if (closure.closed) reviseReason = undefined;
        }
      }
    }
    for (const practice of practices) {
      const effective: ToolUse =
        reviseReason !== undefined && !(closure?.enacted.has(practice.id) ?? false)
          ? { ...part, revising: true, reviseReason }
          : part;
      const trigger = firedBy(practice, effective);
      if (trigger !== undefined) fired.push({ practice, trigger, at });
    }
  }
  if (fired.length === 0) return { text: "", commit: () => {} };
  const before = session === undefined ? [] : firings(root, session);
  const lines: string[] = [];
  const kept: Firing[] = [];
  for (const { practice, trigger, at } of fired) {
    const delivered = before.some((f) => f.practice === practice.id && f.version === practice.version && f.whole);
    const where = at === root ? "" : ` in ${at}`;
    if (delivered) {
      lines.push(`Practice ${practice.id} applies here (${trigger}${where}); delivered whole earlier this session. Enact it when done.`);
    } else {
      lines.push(`This ${trigger}${where} fires a practice. Follow it, and record it with enact when done${where === "" ? "" : `, run from${where}`}.`, ...renderPractice(practice.id, practice));
      if (session !== undefined) lines.push("Record it:", enactTemplate(practice, cli, session, agent, trigger));
    }
    kept.push({ at: now().toISOString(), practice: practice.id, version: practice.version, trigger, whole: !delivered, ...(at === root ? {} : { root: at }) });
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
  // An enactment is recorded where its command ran: the session's own journal, and each other project a firing's command was in.
  const records: Enactment[] = [];
  for (const at of new Set([root, ...fired.flatMap((f) => (f.root === undefined ? [] : [f.root]))])) {
    try {
      records.push(...loadJournal(at).records.filter((r): r is Enactment => r.kind === "enactment" && r.session === session));
    } catch {
      // A journal that cannot be read holds no enactment this stop can see.
    }
  }
  const lines: string[] = [];
  let practices: ModelPractice[] | undefined;
  const owed = new Map<string, Firing>();
  for (const f of fired) {
    if (records.some((e) => e.practice === f.practice && e.at >= f.at)) continue;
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
  } catch {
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
