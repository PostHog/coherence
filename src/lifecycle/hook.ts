/**
 * The hook: what each harness event injects or answers.
 *
 * SessionStart and SubagentStart carry orient's first slice: any escalation
 * awaiting a human first (an escalation heads every read), then the compact
 * lexicon, then the session id as the exact --session value every journal
 * write must carry, a decide template, the journal read command, and a short
 * fixed instruction. Both hosts read it from
 * `hookSpecificOutput.additionalContext`.
 * Stop and SubagentStop run the lexicon check over the files changed in the
 * working tree. On Stop the findings are shown to the human and the session
 * ends. On SubagentStop a rejected name in a changed file, a spec problem, or
 * a structural defect refuses the stop: exit 2 with the reason on stderr,
 * which both hosts read as "continue, and here is why" (Claude Code:
 * https://code.claude.com/docs/en/hooks; Codex: https://learn.chatgpt.com/docs/hooks).
 * An unknown noun is a nomination, reported and never refused. A debt the
 * session has recorded as unable, naming the file, the name, or the
 * invariant, is advisory: the wall is on record and the reader decides.
 * A stop hook that is already active (`stop_hook_active`) never refuses again,
 * so a subagent cannot be held forever.
 * The Stop snapshot of the read trace reaches the instrument the same way the
 * run does, through enforcement's one door to the warm server, so a
 * production snapshot carries hops rather than a hop-less closure.
 * PostToolUse for a file-writing tool is revelation at the edit: the
 * chokepoint invariants that may involve the written file are re-checked
 * through the warm server, and a bypass is printed as additionalContext so
 * the agent sees the structural defect in the same turn, with the two
 * honest options. Stop and SubagentStop also carry the structural defects
 * the latest run left; one refuses a subagent stop.
 * The session's work order rides with orient and regulate: the start prints
 * the active order the session owns (objective, success, boundary) and the
 * rule that maintenance outside the boundary is not this session's to do;
 * the stop says the order is still active and how it is closed.
 * UserPromptSubmit and PostToolUse carry the peer feed: the subjects of what
 * other sessions recorded since this session's cursor, never full records.
 * The cursor advances only after the feed was handed to the host: runHook
 * renders and returns the advance as `commit`, and the command line calls it
 * once its stdout write has succeeded, never before.
 * Spec gaps (d-a1095ef2) ride with both: orient adds one bounded line when
 * entrances outside the adoption baseline carry untrusted work in with no
 * traced control, read from the last complete Structure reading while it
 * still describes the tree (gaps.ts); when it does not, from that reading
 * with the current spec, labeled as the reading before the latest changes,
 * after a bounded wait at a session start for a refresh of this tree that is
 * nearly done. A stop, and a session start that finds the reading stale,
 * starts one refresh in the background, never waited on there (df-84db9e4f). Regulate
 * names the gaps this session touched, advisory: no traced control is not a
 * demonstrated bypass, so a gap never refuses a stop. Undeclared entrances
 * ride with both too (undeclared.ts), detected now by a scan that needs no
 * reading: orient's one line counts them against what was detected and names
 * the folder holding the most with the scaffold command that proposes their
 * bullets; regulate names those in the files the session changed, advisory.
 * The root of every event is confined to the project the hook was installed
 * for: the harness names the working directory on stdin, and a cwd outside
 * that tree is refused with exit 78 rather than read or written.
 * The hook voice is the project's own text at each event (d-d884e343, in the
 * reference): `.coherence/hooks/<Event>.override.md` replaces what the event
 * would say, an empty one is a deliberate silence, and
 * `.coherence/hooks/<Event>.append.md` follows it; an event with nothing of
 * its own to say still speaks a declared file. A refusal is enforcement, so
 * no override reaches its reason; an append follows it. A file whose real
 * path leaves the project root is named as not read, never followed.
 * Practices ride with three events (practice-delivery.ts): orient names each
 * with what fires it; PreToolUse delivers a practice whole when the tool use
 * about to run fires it, before the act rather than after; regulate names one
 * that fired and has no enactment since, advisory, never refused.
 * Declared mirrors ride with PostToolUse (mirrors.ts): an edit to a file a
 * mirror watches reads the list and what it mirrors again and names a
 * disagreement as advice, never a block; a session's start and stop keep the
 * index of watched files from the spec model they already read.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CONFIG_FILE, closeWork, execFile, isCoherenceItself, openWork, readProjectText, real as realSpelling, spawn, userCacheDir, within, writeAtomically } from "../core/index.ts";
import { promisify } from "node:util";
import { lastNamed, loadProjectLexicons, renderCompactWithin, type CheckReport, type Coverage, type Delivered, type Lexicon } from "../lexicon/index.ts";
import type { coverageChanges } from "../lexicon/work.ts";
import type { LanguageAdapter } from "../adapters/adapter.ts";
import type { NoServerAnswer, withWarmAdapter } from "../enforcement/run.ts";
import { HANDED_ON_REASON, SERVER_STARTING_REASON, STILL_LOADING_REASON } from "../records/index.ts";
import { carried, dropCarry, rememberSaid, unsaid } from "./regulate-memory.ts";
import { HOOK_EVENTS, START_EVENTS, TOOL_HOOKS, isHookEvent, type HookEvent } from "./hook-events.ts";
import { hookLatencyOrientText, hookLatencyStopText, latencyBudget, overBudgetLine, recordHookTime } from "./hook-latency.ts";
import { saidIn, toolOf } from "../records/index.ts";
import { keepSaid } from "../records/write.ts";
import { carryBlock, decisionsNear, keepPlaced } from "./carry-over.ts";
import { hasCustomBoundariesPlugin, hookContributorPlugins, languageOfFile, syntaxOf } from "../plugins/languages.ts";
import { invokePlugin } from "../plugins/invoke.ts";
import { parserNotice, staleParsesNotice, startParsers } from "../plugins/syntax-trees.ts";
import { enforcedLanguageOf, readEnforcementConfig } from "../records/index.ts";
import { viaForm } from "../plugins/verify.ts";
import { readPlugins } from "../plugins/registry.ts";
import { changesSince, PLUGIN_API } from "../plugins/plugin.ts";
import { coreLanguageOfExtension, LANGUAGES } from "../adapters/language-files.ts";
import { readConfigFile } from "../adapters/project-config.ts";
import { keepProjectFiles } from "../adapters/project-files.ts";
import { returnFeed, leaveReturn, markChildStart, openFeed, peerFeed } from "../journal/feed.ts";
import { namedLine, openEscalations } from "../journal/read.ts";
import { deadEndBlock, readDeadEnds } from "../spec/dead-ends.ts";
import { filesRead, lastSnapshot, patchFingerprint, recordReadTrace, recordWriteTrace, sessionPatch, snapshotInBackground, snapshotSession, snapshotTrace, type Snapshot } from "../economy/trace.ts";
import { chokepointIndex, loadSpecModel, type ChokepointEntry, type SpecModel } from "../spec/model.ts";
import { loadJournal } from "../journal/store.ts";
import { citesOf, type AnyRecord, type JournalRecord, type Unable } from "../journal/record.ts";
import { loadOrders, loadWork, ownedIn, type WorkOrder } from "../journal/work.ts";
import { DURABLE_FOLDERS, hookProject, installedRoot, type HookProject } from "./project.ts";
import { keepStateFiles } from "./state-files.ts";

import { cacheDir } from "../records/index.ts";
import { mirrorBlock, refreshMirrorsInBackground } from "../readings/mirrors/recorded.ts";
import type { GapState } from "../readings/scope/gaps.ts";
import { practiceContext, practiceOrientText, practiceStopText, toolUseOf } from "./practice-delivery.ts";
import { applyWrittenEdit, namesWrittenFiles, writerNaming, writtenEditSpecs, writtenNames, writtenTexts } from "./host-tools.ts";
import { earlierHookLines, OWN_CLI, versionBlock } from "./version.ts";
import { cliArgs } from "../core/index.ts";
import { fileStemOf } from "../core/index.ts";

const run = promisify(execFile);

export { HOOK_EVENTS, isHookEvent, type HookEvent };

/** The exit code both hosts read as a refusal with the reason on stderr. */
export const REFUSE_EXIT = 2;

/**
 * The exit code for an event whose cwd is not inside the project root this
 * hook was installed for (sysexits EX_CONFIG). Not the refusal code: the
 * agent is told nothing and held on nothing, because the event was not this
 * project's to answer.
 */
export const OUTSIDE_ROOT_EXIT = 78;

/**
 * The most characters a start injection may carry. Claude Code replaces hook
 * output over 10,000 characters with a file preview; Codex spills context over
 * a default 2,500-token threshold (about 10,000 characters at four per token).
 * The instruction rides inside this budget.
 */
export const CONTEXT_BUDGET = 9_500;

/**
 * The most of the vocabulary the start injection presents, in tokens (bytes
 * over four): the lexicon has no ceiling, its presentation does, and what it
 * trims is the least recently named (d-f0da2f1f).
 */
export const VOCABULARY_TOKENS = 2_000;

/** The rule in Coherence's own repository, where its rejected names are defects everywhere; with the session block above it the whole tail stays under 120 words. */
export const INSTRUCTION = [
  "Use these names. A rejected name in prose, a spec, a journal record, or an",
  "identifier is a defect: replace it. A new noun the lexicon lacks must be",
  "declared there as a concept, or mapped as an alias of an existing concept,",
  "before this session ends. Coherence's names describe the tool; the",
  "project's names describe its domain, and inside the project its sense wins.",
].join(" ");

/**
 * The rule in an adopter, matching what the check enforces there: Coherence's
 * vocabulary says what the tool's terms mean and restricts none of the
 * project's words, the project's own rejected names are defects everywhere,
 * and the check fails only on findings newer than the adoption baseline.
 */
export const ADOPTER_INSTRUCTION = [
  "Coherence's names describe the tool and restrict none of this project's",
  "words: in its code, prose, specs, journal records and config, a word",
  "Coherence also uses is the project's, in the project's sense. The",
  "project's rejected names are defects: replace them. Declare a new domain noun",
  "in the lexicon, or map it as an alias, before this session ends. The check",
  "fails only on findings newer than the adoption baseline.",
].join(" ");

/** The agent name a journal write carries when the harness names none: the main thread. */
const MAIN_AGENT = "main";

export interface HookInput {
  cwd?: string;
  session_id?: string;
  agent_type?: string;
  stop_hook_active?: boolean;
  [key: string]: unknown;
}

export interface HookResult {
  stdout: string;
  stderr: string;
  exit: number;
  /**
   * The advance to make once `stdout` has reached the host: the feed cursor
   * moves past what the text covered. Present only when a feed was rendered;
   * the caller that prints is the one that commits, after its write succeeded.
   */
  commit?: () => void;
}

export interface ChangedFiles {
  /** Modified against HEAD plus untracked; empty when git could not answer. */
  files: string[];
  /** Why git could not answer, when it could not: the command and git's own reason. Absent when it answered. */
  failure?: string;
}

/** The most bytes one git listing may carry before it is a failure worth reporting rather than a truncated answer. */
const GIT_LISTING_LIMIT = 64 * 1024 * 1024;

/**
 * Files changed in the working tree at `root`: modified against HEAD plus
 * untracked. Outside a repository the answer is no files, since there is no
 * tree to be clean or dirty; any other failure is reported, never read as a
 * clean tree.
 */
/** Where a session keeps the tree key of its last prompt-time coverage reading. */
function treeKeyPath(root: string, session: string): string {
  return join(root, ".coherence", "lexicon", "sessions", `${fileStemOf(session)}.tree`);
}

/**
 * What the coverage reading's text depends on, cheaply: the commit HEAD
 * names, and every changed or untracked project file git lists, with its
 * size and modification time. A rev-parse, two git listings and a stat each,
 * never a read. HEAD is in it because a checkout, a pull or a branch switch
 * onto a clean tree changes files the listings never name.
 */
async function treeKey(root: string): Promise<string | undefined> {
  const { headCommit } = await import("../lexicon/work.ts");
  const head = headCommit(root);
  if (head === undefined) return undefined;
  const changed = await changedFiles(root);
  if (changed.failure !== undefined) return undefined;
  return `HEAD ${head}\n` + changed.files
    .sort()
    .map((file) => {
      try {
        const stat = statSync(resolve(root, file));
        return `${file} ${stat.size} ${stat.mtimeMs}`;
      } catch {
        return `${file} gone`;
      }
    })
    .join("\n");
}

// The tree is keyed before the reading, so a write during it moves the key and the first prompt reads again.
async function startVocabulary(root: string): Promise<{ reading: Coverage; keepBaseline: (session: string) => void }> {
  const { currentReading, saveBaseline } = await import("../lexicon/work.ts");
  const tree = await treeKey(root);
  const reading = await currentReading(root, await loadProjectLexicons(root));
  const keepBaseline = (session: string): void => {
    saveBaseline(root, session, reading);
    if (tree !== undefined) keepTreeKey(root, session, tree);
  };
  return { reading, keepBaseline };
}

function lastTreeKey(root: string, session: string): string | undefined {
  try {
    return readFileSync(treeKeyPath(root, session), "utf8");
  } catch {
    return undefined;
  }
}

function keepTreeKey(root: string, session: string, key: string): void {
  try {
    mkdirSync(dirname(treeKeyPath(root, session)), { recursive: true });
    writeFileSync(treeKeyPath(root, session), key);
  } catch {
    // Without the key the next prompt reads again; nothing is lost but time.
  }
}

/** A path under .coherence outside the folders a project commits: what install's ignore file leaves out. */
function transientState(path: string): boolean {
  const parts = path.split("/");
  return parts[0] === ".coherence" && parts.length > 1 && parts[1] !== ".gitignore" && parts[1] !== ".gitattributes" && !DURABLE_FOLDERS.includes(parts[1]!);
}

export async function changedFiles(root: string): Promise<ChangedFiles> {
  const listings: string[] = [];
  for (const args of [["diff", "--name-only", "--relative", "HEAD"], ["ls-files", "--others", "--exclude-standard"]]) {
    try {
      listings.push((await run("git", args, { cwd: root, maxBuffer: GIT_LISTING_LIMIT })).stdout);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      if (/not a git repository/i.test(raw)) return { files: [] };
      const reason = raw.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("Command failed")) ?? raw;
      return { files: [], failure: `git ${args.join(" ")} failed: ${reason}` };
    }
  }
  // Coherence's own regenerated state (feed cursors, traces, practice firings, hook times) is never the session's change, ignored by git or not; its durable records are.
  const all = [...new Set(listings.join("\n").split("\n").map((l) => l.trim()).filter((l) => l !== "" && !transientState(l)))];
  // Only the project's own files (a nested repository lists as one folder entry, never the project's); a deletion stays.
  const own = keepProjectFiles(root, all);
  return { files: all.filter((f) => own.has(f) || !existsSync(resolve(root, f))) };
}

/**
 * Escalations no human has acknowledged, under a heading, or nothing. Never
 * shortened: a human must see them whole. Each record an escalation cites
 * (a decision, a work order, any record) is named beneath it by id, kind
 * and subject, so the human sees what the question is about.
 */
export function escalationBlock(root: string): string {
  const journal = loadJournal(root).records;
  const open = openEscalations(journal);
  if (open.length === 0) return "";
  const cited = open.some((e) => citesOf(e).length > 0);
  const byId = new Map<string, AnyRecord>(cited ? [...journal, ...loadWork(root).records].map((record) => [record.id, record]) : []);
  const lines = [`Escalations awaiting a human (${open.length}); answer one with: acknowledge <id> --because "<what the human decided>"`];
  for (const e of open) {
    lines.push(`▲ ${e.id}  ${e.agent}  ${e.what} — ${e.because}`);
    if (e.human !== undefined) lines.push(`  human (as the agent attributes): ${e.human}`);
    for (const id of citesOf(e)) {
      const record = byId.get(id);
      lines.push(`  about ${record === undefined ? `${id} (not found)` : namedLine(record)}`);
    }
  }
  return lines.join("\n") + "\n\n";
}

function sessionOf(input: HookInput): string | undefined {
  const child = [input.agent_id, input.agentId].find((id): id is string => typeof id === "string" && id !== "");
  if(child) return child;
  // Native child events without a child id cannot honestly charge the parent's session.
  if(typeof input.hook_event_name === "string" && input.hook_event_name.startsWith("Subagent")) return undefined;
  return typeof input.session_id === "string" && input.session_id !== "" ? input.session_id : undefined;
}

function agentOf(input: HookInput): string {
  return typeof input.agent_type === "string" && input.agent_type !== "" ? input.agent_type : MAIN_AGENT;
}

/** The walls this session recorded as unable: a debt one of them names is advisory at the stop, never refused. */
export function unableWalls(root: string, input: HookInput): Unable[] {
  const session = sessionOf(input);
  if (session === undefined) return [];
  return loadJournal(root).records.filter((r): r is Unable => r.kind === "unable" && r.session === session);
}

/** The unable record whose text names one of the keys, when one does: the wall that stands between the session and this debt. */
function excusedBy(walls: readonly Unable[], keys: readonly string[]): Unable | undefined {
  const wanted = keys.map((k) => k.toLowerCase()).filter((k) => k !== "");
  return walls.find((wall) => {
    const text = `${wall.what}\n${wall.because}`.toLowerCase();
    return wanted.some((k) => text.includes(k));
  });
}

const ADVISORY = (wall: Unable): string => `advisory: recorded unable ${wall.id} (${wall.what})`;

/** The rule an owning session reads at orient. */
export const BOUNDARY_RULE = "Maintenance outside the boundary is not this session's to do: record it (unable, defect, conjecture) and leave it.";

function orderLines(order: WorkOrder): string[] {
  return [`  objective: ${order.objective}`, `  success:   ${order.success}`, `  boundary:  ${order.boundary}`];
}

/** The work orders the session owns, for orient: the active one it binds to, or why nothing binds, and an open one it has not taken up. */
export function workBlock(root: string, input: HookInput): string {
  const session = sessionOf(input);
  if (session === undefined) return "";
  const orders = loadOrders(root);
  const active = ownedIn(orders, session, "active");
  const open = ownedIn(orders, session, "open");
  if (active.length === 0 && open.length === 0) return "";
  const agent = agentOf(input);
  const lines: string[] = [];
  if (active.length === 1) {
    const order = active[0]!;
    lines.push(`Work order ${order.id} (active; every journal write and run this session makes binds to it):`, ...orderLines(order), `  ${BOUNDARY_RULE}`);
  } else if (active.length > 1) {
    lines.push(`This session owns ${active.length} active work orders, so nothing binds by inference; pass --work <id> on each write:`);
    for (const order of active) lines.push(`  ${order.id}  ${order.objective}`);
    lines.push(`  ${BOUNDARY_RULE}`);
  }
  for (const order of open) {
    lines.push(`Work order ${order.id} is open, not active; nothing binds to it until: work move ${order.id} active --because "<taking it up>" --session ${session} --agent ${agent}`, ...orderLines(order));
  }
  return lines.join("\n") + "\n\n";
}

/** What regulate says about an order still active at the stop: it is closed with work close, and nothing else closes it. */
export function workStopText(root: string, input: HookInput): string {
  const session = sessionOf(input);
  if (session === undefined) return "";
  const active = ownedIn(loadOrders(root), session, "active");
  if (active.length === 0) return "";
  const agent = agentOf(input);
  return active
    .map((order) => `Work order ${order.id} is still active (${order.objective}). When its success criterion holds, close it: work close ${order.id} --because "<what was done>" --session ${session} --agent ${agent}`)
    .join("\n");
}

/**
 * How a session at this root invokes the tool: its own source tree, or the
 * checkout this hook ran from, as a path from the root (`node
 * ../coherence/src/cli.ts`) or, when that climbs further than a sibling of a
 * worktree's main checkout, absolute. It is never a path into the project's
 * node_modules, which a pnpm-safe install leaves alone.
 */
export async function cliName(root: string, cli: string = OWN_CLI): Promise<string> {
  if (await isCoherenceItself(root)) return "node src/cli.ts";
  // Both sides are compared as real paths, except the checkout's own folder, which keeps the name it was reached by.
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const checkout = dirname(dirname(cli));
  const rel = relative(real(root), join(real(dirname(checkout)), basename(checkout), relative(checkout, cli)));
  const path = rel.split(sep).filter((part) => part === "..").length <= 4 ? rel : cli;
  return `node ${/[\s"'$`\\]/.test(path) ? JSON.stringify(path) : path}`;
}

/** The session id as the exact --session value, write and read commands, and the rule. */
export async function sessionBlock(root: string, input: HookInput): Promise<string> {
  const session = sessionOf(input);
  const agent = agentOf(input);
  const cli = await cliName(root);
  const id = session ?? "<the id your harness shows>";
  const coordinator = !isMainThread(input) && typeof input.session_id === "string" && input.session_id !== "" && input.session_id !== session ? input.session_id : undefined;
  return [
    `Session: ${session ?? "unknown"}`,
    `Every journal write needs --session ${id} --agent ${agent}. Record a choice as:`,
    ...(coordinator === undefined ? [] : [`This is your own session, not your coordinator's (${coordinator}): never write under that one, even when a prompt passes it on; what you record reaches the coordinator on its own when you stop.`]),
    `  ${cli} decide "<chose>" --over "<rejected>" --because "<why>" --session ${id} --agent ${agent}`,
    "Read the project journal from the project root:",
    `  ${cli} journal`,
    (await isCoherenceItself(root)) ? INSTRUCTION : ADOPTER_INSTRUCTION,
  ].join("\n") + "\n";
}

const OPEN_REQUIREMENT_LINES = 12;

/**
 * The spec model each part of one event reads, loaded once per event: a
 * stop's spec text, its gap check, its refresh check and its practice lines
 * all read the same tree, which nothing changes while the event runs. Scoped
 * per `runHook` invocation via AsyncLocalStorage so overlapping calls never
 * share or overwrite each other's snapshot, and callers outside an event
 * always load afresh.
 */
const eventModelsStore = new AsyncLocalStorage<Map<string, SpecModel | { error: string }>>();

function specModelOrNull(root: string): SpecModel | { error: string } {
  const store = eventModelsStore.getStore();
  const held = store?.get(root);
  if (held !== undefined) return held;
  let model: SpecModel | { error: string };
  try {
    model = loadSpecModel(root);
  } catch (e) {
    model = { error: e instanceof Error ? e.message : String(e) };
  }
  store?.set(root, model);
  return model;
}

function loadedSpecModel(root: string): SpecModel | undefined {
  const model = specModelOrNull(root);
  return "error" in model ? undefined : model;
}

/** Requirements still short of invariant, and grammar problems, for orient. */
/** How long the invariant floor may go without a run that grades before orient names it. */
export const FLOOR_QUIET_DAYS = 14;

/** The orient line for a floor no full run has moved in FLOOR_QUIET_DAYS, or undefined while one has (or no run exists). */
export function floorQuiet(runs: SpecModel["runs"], now: number): string | undefined {
  if (runs === undefined) return undefined;
  const since = runs.graded === undefined ? undefined : Date.parse(runs.graded);
  if (since !== undefined && Number.isFinite(since) && now - since <= FLOOR_QUIET_DAYS * 86_400_000) return undefined;
  const age = since === undefined || !Number.isFinite(since) ? "no full run has graded every bullet" : `the last full run that graded every bullet was ${Math.floor((now - since) / 86_400_000)} days ago (${runs.graded})`;
  return `Invariant floor: ${age}; a scoped run moves only its own bullets and an edit's check records its entries ungraded, so the rest of the floor stands where that run left it. Run: run`;
}

/**
 * The lines orient carries about the project's languages' instruments, each
 * from its language plugin's notice slot (TypeScript's: the project's
 * TypeScript ships no tsserver, from 7 on, and Coherence reads with its own):
 * said once, at the start, where the agent reads, so a reading made by
 * another compiler than the project's is never a surprise. Beside them, a
 * store of kept parses a warm-up found stale (syntax-trees.ts), since a
 * reading made from stale parses is as much a surprise.
 */
export function languageNoticeBlock(root: string): string {
  let languages: readonly string[];
  try {
    languages = readEnforcementConfig(root).languages;
  } catch {
    return "";
  }
  return languages.map((language) => syntaxOf(language, "notice")?.(root) ?? "").filter((notice) => notice !== "").map((notice) => `${notice}\n\n`).join("") + staleParsesNotice() + parserNotice();
}

export function specBlock(root: string, now: number = Date.now()): string {
  const model = specModelOrNull(root);
  if ("error" in model) return `Spec: not readable (${model.error})\n\n`;
  if (model.components.length === 0) return "";
  const open = model.components.flatMap((c) => c.invariants.filter((i) => i.state === "requirement").map((i) => ({ c, i })));
  const lines: string[] = [];
  if (model.problems.length > 0) lines.push(`Spec problems (${model.problems.length}); run: spec --check`);
  if (open.length > 0) {
    lines.push(`Open requirements (${open.length} of ${model.counts.bullets} bullets). A requirement becomes an invariant when it has enforcement, a witnessed refutation, and its checklist; scaffold prints the shape.`);
    for (const { c, i } of open.slice(0, OPEN_REQUIREMENT_LINES)) lines.push(`○ ${c.folder}/${i.name} — lacks: ${i.lacks.join(", ")}`);
    if (open.length > OPEN_REQUIREMENT_LINES) lines.push(`  and ${open.length - OPEN_REQUIREMENT_LINES} more; run: spec --check`);
  }
  // The invariant floor moves only with a run that grades: an edit's check records its entries ungraded, so a project
  // that only edits keeps a floor as old as its last full run, and says so.
  const quiet = floorQuiet(model.runs, now);
  if (quiet !== undefined) lines.push(quiet);
  // Advisory: edits whose chokepoint check was deferred while a language server loaded and never ran since.
  const deferred = model.deferredChecks ?? [];
  if (deferred.length > 0) {
    const files = [...new Set(deferred.flatMap((d) => d.files))];
    const named = files.length === 0 ? `${deferred.length} chokepoint invariant${deferred.length === 1 ? "" : "s"}` : `edits to ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`;
    lines.push(`Deferred checks (${deferred.length}): ${named} wait on a chokepoint check since ${deferred[0]!.at.slice(0, 16).replace("T", " ")} UTC; run: run --form chokepoint`);
  }
  // A subsystem collecting defects across classes and rounds after its first guard: the design is wrong, not one guard (journal/dead-ends.ts). Never shortened.
  lines.push(...deadEndBlock(readDeadEnds(root, model.components, new Date(now))));
  // A defect in a class already guarded: the protection was weaker than claimed (journal/defects.ts).
  const failures = model.defects?.guardFailures ?? [];
  if (failures.length > 0) {
    lines.push(`Guard failures (${failures.length}): a defect arrived in a class a guard already covered, so the guard was weaker than claimed; strengthen it and refute it again.`);
    for (const g of failures.slice(0, OPEN_REQUIREMENT_LINES)) lines.push(`✕ ${g.id} in class ${g.class}, guarded by ${g.guard} since ${g.resolution}`);
    if (failures.length > OPEN_REQUIREMENT_LINES) lines.push(`  and ${failures.length - OPEN_REQUIREMENT_LINES} more; run: spec --check`);
  }
  return lines.length === 0 ? "" : lines.join("\n") + "\n\n";
}

export interface SpecDebt {
  text: string;
  problems: number;
  defects: number;
  /** Problems and structural defects no unable record of the session names: what a subagent stop is refused for. */
  owed: number;
}

/**
 * What the spec owes at stop: problems and structural defects refuse a
 * subagent stop, unless the session recorded unable naming the spec file or
 * the invariant, which makes that item advisory; open requirements are shown
 * and left to the human.
 */
export function specStopText(root: string, changed: readonly string[] = [], walls: readonly Unable[] = []): SpecDebt {
  const model = specModelOrNull(root);
  if ("error" in model) return { text: `Spec: not readable (${model.error})`, problems: 0, defects: 0, owed: 0 };
  if (model.components.length === 0) return { text: "", problems: 0, defects: 0, owed: 0 };
  const touched = new Set(changed.map((p) => p.split(sep).join("/")));
  const open = model.components.flatMap((c) => c.invariants.filter((i) => i.state === "requirement").map((i) => ({ c, i })));
  const broken = model.components.flatMap((c) => c.invariants.filter((i) => i.state === "structural defect").map((i) => ({ c, i })));
  const mine = open.filter(({ c }) => touched.has(c.specPath));
  const lines: string[] = [];
  let owed = 0;
  for (const p of model.problems) {
    const wall = excusedBy(walls, [p.file]);
    if (wall === undefined) owed += 1;
    lines.push(`PROBLEM  ${p.file}:${p.line}  ${p.message}${wall === undefined ? "" : `\n         ${ADVISORY(wall)}`}`);
  }
  for (const { c, i } of broken) {
    const wall = excusedBy(walls, [`${c.folder}/${i.name}`, i.name]);
    if (wall === undefined) owed += 1;
    for (const d of i.defects) lines.push(`✕ ${c.folder}/${i.name} — structural defect (${d.form}, run ${d.at.slice(0, 10)}): ${d.reason}${wall === undefined ? "" : `\n  ${ADVISORY(wall)}`}`);
  }
  if (broken.length > 0) lines.push(`A structural defect stands until the reference is routed through the chokepoint or a human acknowledges a retirement (escalate, then acknowledge).`);
  for (const { c, i } of mine.slice(0, OPEN_REQUIREMENT_LINES)) lines.push(`○ ${c.folder}/${i.name} — still a requirement; lacks: ${i.lacks.join(", ")}`);
  if (mine.length > OPEN_REQUIREMENT_LINES) lines.push(`  and ${mine.length - OPEN_REQUIREMENT_LINES} more in specs this session changed`);
  if (open.length > 0) lines.push(`${open.length} requirement${open.length === 1 ? "" : "s"} open in the project${mine.length > 0 ? `, ${mine.length} in specs this session changed` : ""}; run: spec --check`);
  return { text: lines.join("\n"), problems: model.problems.length, defects: broken.length, owed };
}

/**
 * The lexicon check over the changed files at stop, as text, and what of it
 * is owed: a rejected name refuses a subagent stop unless the session
 * recorded unable naming the file or the name; an unknown noun is a
 * nomination the tool cannot prove, so it is reported and never refused.
 */
export async function lexiconStopText(report: CheckReport | undefined, walls: readonly Unable[] = []): Promise<{ text: string; owed: number }> {
  if (report === undefined) return { text: "", owed: 0 };
  const { failingRejected, formatReport, hasFindings } = await import("../lexicon/work.ts");
  if (!hasFindings(report)) return { text: "", owed: 0 };
  const lines = formatReport(report).trimEnd().split("\n");
  const failing = failingRejected(report);
  let owed = 0;
  const out: string[] = [];
  let next = 0;
  for (const line of lines) {
    out.push(line);
    if (!line.startsWith("REJECTED NAME")) continue;
    const finding = failing[next];
    next += 1;
    if (finding === undefined) continue;
    const wall = excusedBy(walls, [finding.file, finding.name]);
    if (wall === undefined) owed += 1;
    else out.push(`               ${ADVISORY(wall)}`);
  }
  return { text: out.join("\n") + "\n", owed };
}

/** Active code languages for write-time boundary filtering: prefers the hook cache, falling back to project config when a custom provider runs on a cold cache. */
function boundaryLanguagesFor(root: string, cache: import("../core/pure.ts").BoundaryCache | undefined): readonly string[] | undefined {
  if (cache !== undefined && cache.languages.length > 0) return cache.languages;
  try {
    const langs = readEnforcementConfig(root).languages;
    return langs.length > 0 ? langs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Single hook-time chokepoint for write-time boundary checks: unconditionally
 * starts tree-sitter parsers before calling `checkBoundaryWrites` so neither
 * built-in nor delegating custom boundaries providers can ever throw
 * `COHERENCE_PARSERS_NOT_STARTED` on a cold cache.
 */
async function checkBoundariesWithParsers(
  root: string,
  writes: readonly { file: string; text: string; existing?: string }[],
  cache: import("../core/pure.ts").BoundaryCache | undefined,
): Promise<string> {
  await startParsers();
  const { checkBoundaryWrites, formatWriteBoundaryFindings } = await import("../economy/boundaries.ts");
  return formatWriteBoundaryFindings(checkBoundaryWrites(root, writes, cache));
}

/** Write-time boundary steering before a write lands: checks incoming imports against the cached snapshot without scanning the tree, and nudges unread high-fan-in hubs once per session. */
export async function boundaryBeforeWrite(
  root: string,
  input: HookInput,
  host: string,
  session?: string,
): Promise<{ text: string; commit: () => void }> {
  const raw = writtenTexts(input);
  const targetNames = raw.length > 0 ? raw.map((r) => r.name) : writtenPaths(input, host);
  if (targetNames.length === 0) return { text: "", commit: () => {} };
  try {
    const { hasBreakingExportEdit, hubContextForSession, isCleanFacadeHub, loadBoundaryCache } = await import("../economy/boundaries.ts");
    const cache = loadBoundaryCache(root);
    const hasCustomProvider = hasCustomBoundariesPlugin(root);
    if (!hasCustomProvider && (cache === undefined || cache.components.length < 2)) return { text: "", commit: () => {} };
    const projectTargets = [...new Set(
      targetNames.flatMap((name) => {
        const absolute = resolve(host, name);
        if (!within(root, absolute)) return [];
        return [relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/")];
      }),
    )];
    const writes = raw.flatMap(({ name, text }) => {
      const absolute = resolve(host, name);
      if (!within(root, absolute)) return [];
      const file = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
      let existing: string | undefined;
      try {
        existing = readFileSync(absolute, "utf8");
      } catch {
        existing = undefined;
      }
      return [{ file, text, ...(existing === undefined ? {} : { existing }) }];
    });
    const existingByFile = new Map(writes.flatMap((w) => (w.existing === undefined ? [] : [[w.file, w.existing] as const])));
    const activeLanguages = boundaryLanguagesFor(root, cache);
    const codeWrites = activeLanguages === undefined ? [] : writes.filter((w) => languageOfFile(w.file, activeLanguages) !== undefined);
    const needsBoundaryCheck = codeWrites.length > 0;
    const cleanFacadeTargets =
      session === undefined || cache?.hubs === undefined
        ? []
        : projectTargets.filter((file) => {
            const hub = cache.hubs![file];
            return hub !== undefined && isCleanFacadeHub(hub) && languageOfFile(file, cache.languages) !== undefined;
          });
    const breakingExportFiles = new Set<string>();
    if (cache !== undefined && cleanFacadeTargets.length > 0) {
      await startParsers();
      const specsByFile = new Map<string, ReturnType<typeof writtenEditSpecs>[number]>();
      for (const spec of writtenEditSpecs(input)) {
        const absolute = resolve(host, spec.name);
        if (!within(root, absolute)) continue;
        const file = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
        specsByFile.set(file, spec);
      }
      for (const file of cleanFacadeTargets) {
        const spec = specsByFile.get(file);
        const lang = languageOfFile(file, cache.languages);
        if (spec === undefined || lang === undefined) continue;
        const existing = existingByFile.get(file) ?? (() => {
          try {
            return readFileSync(resolve(root, file), "utf8");
          } catch {
            return undefined;
          }
        })();
        if (existing === undefined) continue;
        const projected = applyWrittenEdit(existing, spec);
        if (projected !== undefined) {
          if (hasBreakingExportEdit(root, file, existing, projected, lang)) breakingExportFiles.add(file);
        } else if (spec.replacements !== undefined && spec.replacements.length > 0) {
          const oldCombined = spec.replacements.map((r) => r.oldText).join("\n");
          const newCombined = spec.replacements.map((r) => r.newText).join("\n");
          if (hasBreakingExportEdit(root, file, oldCombined, newCombined, lang)) breakingExportFiles.add(file);
        }
      }
    }
    const hub =
      session === undefined
        ? { text: "", commit: () => {} }
        : hubContextForSession(root, session, projectTargets, new Set(filesRead(root, session)), cache, breakingExportFiles);
    const boundaryText = needsBoundaryCheck ? await checkBoundariesWithParsers(root, codeWrites, cache) : "";
    const text = [boundaryText, hub.text].filter((s) => s !== "").join("\n");
    return { text, commit: hub.commit };
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    return { text: "", commit: () => {} };
  }
}

/** Post-write boundary check over the full written files on disk (catches multi-line imports and shell edits); spec/config edits only invalidate the cache. */
export async function boundaryAfterWrite(root: string, written: readonly string[]): Promise<string> {
  if (written.length === 0) return "";
  try {
    const { invalidateBoundaryCache, loadBoundaryCache } = await import("../economy/boundaries.ts");
    if (written.some((f) => f.endsWith(".spec.md") || f === CONFIG_FILE)) {
      invalidateBoundaryCache(root);
      return "";
    }
    const cache = loadBoundaryCache(root);
    const hasCustomProvider = hasCustomBoundariesPlugin(root);
    if (!hasCustomProvider && (cache === undefined || cache.components.length < 2)) return "";
    // Filter to recognized code files before running git show HEAD:<file> or starting parsers.
    const activeLanguages = boundaryLanguagesFor(root, cache);
    const codeWritten = activeLanguages === undefined ? [] : written.filter((file) => languageOfFile(file, activeLanguages) !== undefined);
    if (codeWritten.length === 0) return "";
    const skipHead = cache === undefined || cache.baseline.length === 0;
    const writes = (
      await Promise.all(
        codeWritten.map(async (file) => {
          let text: string;
          try {
            text = readFileSync(resolve(root, file), "utf8");
          } catch {
            return undefined;
          }
          let existing: string | undefined;
          if (skipHead) {
            try {
              existing = (await run("git", ["show", `HEAD:${file}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT })).stdout;
            } catch {
              existing = undefined;
            }
          }
          return { file, text, ...(existing === undefined ? {} : { existing }) };
        }),
      )
    ).filter((w): w is { file: string; text: string; existing?: string } => w !== undefined);
    if (writes.length === 0) return "";
    return await checkBoundariesWithParsers(root, writes, cache);
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    return "";
  }
}

/** Boundary check at Stop / SubagentStop over changed files; recomputes exact boundaries and refreshes the cache. */
export async function boundaryStopText(root: string, changed: readonly string[], walls: readonly Unable[], model?: SpecModel): Promise<{ text: string; owed: number }> {
  if (model !== undefined && model.components.length < 2) return { text: "", owed: 0 };
  if (changed.length === 0) {
    try {
      const { readBoundaryBaseline } = await import("../economy/boundaries.ts");
      readBoundaryBaseline(root);
      return { text: "", owed: 0 };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { text: `  [error] ${detail}`, owed: 1 };
    }
  }
  try {
    const { analyzeBoundaries } = await import("../economy/boundaries.ts");
    const { importsOf } = await import("../economy/source.ts");
    const { languageOfFile } = await import("../records/index.ts");
    const effectiveModel = model ?? loadedSpecModel(root);
    const report = analyzeBoundaries(root, { model: effectiveModel, writeCache: true });
    if (report.components.length < 2) return { text: "", owed: 0 };
    const changedSet = new Set(changed);
    const changedSpecs = changed.filter((f) => f.endsWith(".spec.md"));
    const newSpecComponents = new Set<string>();
    const exposesChangedComponents = new Set<string>();
    const layerChangedComponents = new Set<string>();
    let layersTableChanged = false;
    if (changedSpecs.length > 0 && effectiveModel !== undefined) {
      const { parseSpec } = await import("../spec/grammar.ts");
      const bySpec = new Map(effectiveModel.components.map((c) => [c.specPath, c]));
      for (const specFile of changedSpecs) {
        const comp = bySpec.get(specFile);
        if (comp === undefined) continue;
        let headText: string | undefined;
        try {
          const res = await run("git", ["show", `HEAD:./${specFile}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT });
          headText = res.stdout;
        } catch {
          headText = undefined;
        }
        if (headText === undefined) {
          // Brand-new component spec (not at HEAD): can introduce new cycles, layer, or surface rules.
          newSpecComponents.add(comp.folder);
          if (effectiveModel.entry !== undefined && comp.folder === effectiveModel.entry && (effectiveModel.layers?.length ?? 0) > 0) {
            layersTableChanged = true;
          }
          continue;
        }
        const nowParsed = parseSpec(readProjectText(join(root, specFile), "spec"), specFile);
        const headParsed = parseSpec(headText, specFile);
        if (JSON.stringify(nowParsed.exposes ?? null) !== JSON.stringify(headParsed.exposes ?? null)) {
          exposesChangedComponents.add(comp.folder);
        }
        if (nowParsed.layer !== headParsed.layer) {
          layerChangedComponents.add(comp.folder);
        }
        if (
          effectiveModel.entry !== undefined &&
          comp.folder === effectiveModel.entry &&
          JSON.stringify(nowParsed.layers ?? null) !== JSON.stringify(headParsed.layers ?? null)
        ) {
          layersTableChanged = true;
        }
      }
    }
    const specTriggers = (f: { kind: string; fromComponent: string; toComponent: string }): boolean => {
      if (newSpecComponents.has(f.fromComponent) || newSpecComponents.has(f.toComponent)) return true;
      if (f.kind === "surface") return exposesChangedComponents.has(f.toComponent);
      if (f.kind === "layer") return layersTableChanged || layerChangedComponents.has(f.fromComponent) || layerChangedComponents.has(f.toComponent);
      return false;
    };
    const active = report.findings.filter((f) => !f.baselined && (changedSet.has(f.fromFile) || specTriggers(f)));
    if (active.length === 0) return { text: "", owed: 0 };

    // When a project has no recorded boundary baseline yet, pre-existing imports already committed at HEAD stay advisory
    // so upgrading never refuses an unrelated edit in a legacy file; newly added violating imports (or imports made
    // illegal by a spec edit to exposes:/layer:/## layers) still refuse.
    const headImportsByFile = new Map<string, Set<string> | undefined>();
    const importedAtHead = async (file: string): Promise<Set<string> | undefined> => {
      if (headImportsByFile.has(file)) return headImportsByFile.get(file);
      const lang = languageOfFile(file, report.languages.read);
      if (lang === undefined) {
        headImportsByFile.set(file, undefined);
        return undefined;
      }
      try {
        const res = await run("git", ["show", `HEAD:./${file}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT });
        const targets = new Set(importsOf(root, file, res.stdout, lang).map((i) => i.module));
        headImportsByFile.set(file, targets);
        return targets;
      } catch {
        headImportsByFile.set(file, undefined);
        return undefined;
      }
    };

    const lines: string[] = [];
    let owed = 0;
    for (const f of active) {
      const wall = excusedBy(walls, [f.fromFile, f.toFile, f.key]);
      const preExisting = !specTriggers(f) && report.baseline === undefined && (await importedAtHead(f.fromFile))?.has(f.toFile) === true;
      lines.push(`  [${f.kind}] ${f.fromFile} -> ${f.toFile}: ${f.detail}`);
      lines.push(`    ${f.guidance}`);
      if (wall !== undefined) {
        lines.push(`    ${ADVISORY(wall)}`);
      } else if (preExisting) {
        lines.push("    (advisory: pre-existing at HEAD; run `boundaries baseline` to freeze legacy coupling)");
      } else {
        owed += 1;
      }
    }
    return { text: lines.join("\n"), owed };
  } catch (error) {
    if (isParsersNotStarted(error)) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return { text: `  [error] ${detail}`, owed: 1 };
  }
}

/** Compact orient line describing declared layers/surfaces, or adoption guidance for multi-component repos without them (reads cached summary only). */
export async function boundaryBlock(root: string): Promise<string> {
  const held = specModelOrNull(root);
  if ("error" in held || held.components.length < 2) return "";
  try {
    const { boundaryOrientText, loadBoundaryCache } = await import("../economy/boundaries.ts");
    return boundaryOrientText(held, loadBoundaryCache(root));
  } catch {
    return "";
  }
}

/** Seed the boundary hook cache once when absent so turn-1 PreToolUse has boundary steering. */
export async function seedBoundaryCache(root: string): Promise<void> {
  const heldAtStart = specModelOrNull(root);
  if (!("error" in heldAtStart) && heldAtStart.components.length >= 2) {
    try {
      const { loadBoundaryCache, refreshBoundaryCache } = await import("../economy/boundaries.ts");
      if (loadBoundaryCache(root) === undefined) refreshBoundaryCache(root, heldAtStart);
    } catch {
      // Never fail SessionStart over an advisory cache seed.
    }
  }
}

/** Write-time advice before a writing tool's write lands: its text, and the file's text now, looked up in the kept index; silent when none is kept. */
export async function adviceBeforeWrite(root: string, session: string | undefined, input: HookInput, host: string): Promise<{ text: string; commit: () => void }> {
  const none = { text: "", commit: () => {} };
  const { loadAdvice, sessionAdvice } = await import("../readings/mirrors/advice.ts");
  if (session === undefined || loadAdvice(root) === undefined) return none;
  const specsByFile = new Map<string, ReturnType<typeof writtenEditSpecs>[number]>();
  for (const spec of writtenEditSpecs(input)) {
    const absolute = resolve(host, spec.name);
    if (!within(root, absolute)) continue;
    specsByFile.set(relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/"), spec);
  }
  const writes = writtenTexts(input).flatMap(({ name, text }) => {
    const absolute = resolve(host, name);
    if (!within(root, absolute)) return [];
    const file = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
    let existing = "";
    try {
      existing = readFileSync(absolute, "utf8");
    } catch {
      existing = "";
    }
    const spec = specsByFile.get(file);
    const postEditText: string | null =
      spec === undefined
        ? null
        : spec.fullText !== undefined
          ? spec.fullText
          : applyWrittenEdit(existing, spec) ?? null;
    return [{ file, text, existing, postEditText }];
  });
  return sessionAdvice(root, session, writes);
}

/** Fold the homes these written files define into the session's advice overlay; a no-op when no index is kept. */
export async function foldAfterWrite(root: string, session: string | undefined, files: readonly string[]): Promise<void> {
  const { foldWrites, loadAdvice } = await import("../readings/mirrors/advice.ts");
  if (session === undefined || loadAdvice(root) === undefined) return;
  const texts = files.flatMap((file) => {
    try {
      return [{ file, text: readFileSync(resolve(root, file), "utf8") }];
    } catch {
      return [];
    }
  });
  foldWrites(root, session, texts);
}

/** Write-time advice after a shell command: the project's code files it changed since this session last looked, looked up whole; silent when no index is kept. */
export async function adviceAfterShell(root: string, session: string | undefined): Promise<{ text: string; commit: () => void }> {
  const none = { text: "", commit: () => {} };
  const { changedSince, foldWrites, loadAdvice, sessionAdvice } = await import("../readings/mirrors/advice.ts");
  const loaded = loadAdvice(root);
  if (session === undefined || loaded === undefined) return none;
  const changed = await changedFiles(root);
  const files = changedSince(root, session, changed.files);
  const hasMigrations = (loaded.index.migrations?.length ?? 0) > 0;
  const writes = await Promise.all(
    files.map(async (f) => {
      let priorImports: string | undefined;
      if (hasMigrations) {
        try {
          priorImports = (await run("git", ["show", `HEAD:${f.file}`], { cwd: root, maxBuffer: GIT_LISTING_LIMIT })).stdout;
        } catch {
          priorImports = "";
        }
      }
      return { ...f, existing: f.text, ...(priorImports === undefined ? {} : { priorImports }) };
    })
  );
  const said = sessionAdvice(root, session, writes, undefined, { recheck: true });
  foldWrites(root, session, files);
  return said;
}

/**
 * The project-relative paths a tool event wrote under the root; none when it
 * wrote no file there. `host` is the folder the host runs in, which a tool's
 * relative path is written from: the root, unless the project is nested below
 * the folder holding the host's settings.
 */
export function writtenFiles(root: string, input: HookInput, host: string = root): string[] {
  return writtenPaths(input, host).flatMap((absolute) => {
    if (!within(root, absolute)) return [];
    // Both sides as real paths: a root and a file reached through different symbolic links name one tree (df-ccfd4309).
    const rel = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
    return rel && rel !== ".." && !rel.startsWith("../") ? [rel] : [];
  });
}

/**
 * Every path a tool event writes, absolute: a writing tool's named files and
 * a patch's, a relative one resolved against `host`, the folder the host
 * runs in; and what a shell command writes, against the folder it runs in
 * (the event's cwd, else `host`). Which tools write, and how each names its
 * files, is host-tools.ts's: a tool it does not declare writes nothing but
 * what a command in its input writes. Words only: nothing is read or stat'd.
 */
export function writtenPaths(input: HookInput, host: string): string[] {
  const { named, shell } = writtenNames(input);
  const ran = typeof input.cwd === "string" && isAbsolute(input.cwd) ? input.cwd : host;
  return [...new Set([...named.map((path) => resolve(host, path)), ...shell.map((path) => resolve(ran, path))])];
}

/** The written files that are the project's own: a nested checkout's or an ignored file is not this session's patch. */
function keepProjectFilesOf(root: string, files: readonly string[]): string[] {
  if (files.length === 0) return [];
  const own = keepProjectFiles(root, files);
  return files.filter((f) => own.has(f));
}

/**
 * Revelation at the edit: re-check the chokepoint invariants the written file
 * may involve and describe any structural defect, or nothing.
 */
export async function editContext(root: string, input: HookInput, options: HookOptions = {}): Promise<string> {
  // Only the project's own files are evidence: an edit in a nested checkout (an agent's worktree under the root) or to an
  // ignored file is not an edit to this project, and re-checking it would load that checkout into this project's instrument.
  const written = writtenFiles(root, input, options.host);
  const own = keepProjectFiles(root, written);
  const files = written.filter((file) => own.has(file));
  if (files.length === 0) return "";
  const session = sessionOf(input);
  const found = await touchedInvariants(root, files);
  if (!("model" in found) || found.touched.length === 0) return found.said;
  // Without a session no stop could make a check put off, so an edit with none waits on the server as before.
  // With one, an edit that finds no server starts it and waits what is left of the latency budget: tsgo loads inside
  // it, so the defect is said at the edit that made it; a server that loads past it has its check put off to the stop.
  // A warm-up that started nothing puts nothing off: no stop would find a server to make the check.
  const warm = options.warm;
  let unstarted = false;
  const putOff: PutOff = warm === undefined || session === undefined ? {} : {
    start: (language) => {
      unstarted = !warm(root, language);
      return !unstarted;
    },
    waitWarmMs: options.editWaitMs ?? editServerWaitMs(root, options.startedAt),
    onNoServer: () => {
      if (unstarted) return { reason: NONE_STARTED, deferred: false };
      deferEditCheck(root, session, files);
      return { reason: SERVER_STARTING_REASON, deferred: true };
    },
  };
  return found.said + (await checkAtEdit(root, input, options, files, found.model, found.touched, putOff));
}

/**
 * The chokepoint invariants the files may touch, read the light way
 * (chokepointIndex) and, when that cannot answer, from the whole spec model,
 * with what was said about the fallback; only what was said when neither reads.
 */
async function touchedInvariants(root: string, files: readonly string[]): Promise<{ model: SpecModel; touched: string[]; said: string } | { said: string }> {
  const { mayTouch } = await import("../enforcement/run.ts");
  // A name in a file of none of the project's languages is prose, never a reference (a notes file that says "write"): only the
  // file's place in the latest run can tie it to an invariant. An unreadable config keeps every text, toward the slow path.
  const code = codeFiles(root);
  const texts = new Map(files.map((file) => {
    const absolute = resolve(root, file);
    return [file, existsSync(absolute) && code(file) ? readProjectText(absolute, "source") : undefined] as const;
  }));
  // Anything that keeps the light way from answering falls back to the whole model, as before it existed, and the answer says
  // so: an optimization of a check fails toward the slow, correct path, never toward silence.
  try {
    const entries = chokepointIndex(root, files);
    const touched = [...new Set(entries.filter((i) => files.some((file) => mayTouch(i, file, texts.get(file)))).map((i) => i.name))];
    // The run needs only the touched invariants, their components and their enforcements: never the whole model.
    return { model: chokepointModel(root, entries.filter((i) => touched.includes(i.name))), touched, said: "" };
  } catch (error) {
    const without = `${error instanceof Error ? error.message : String(error)}; the whole spec model and run store were read instead`;
    await startParsers();
    const whole = specModelOrNull(root);
    if ("error" in whole) return { said: `Coherence checked this edit without its index: ${without}, and the spec is not readable (${whole.error})\n` };
    const touched = [...new Set(whole.components.flatMap((c) => c.invariants.filter((i) => i.enforcements.some((e) => e.form === "chokepoint") && files.some((file) => mayTouch(i, file, texts.get(file)))).map((i) => i.name)))];
    return { model: whole, touched, said: `Coherence checked this edit without its index: ${without}.\n` };
  }
}

/** Whether a project file is written in one of the project's languages, built-in, provided by a plugin or declared. */
function codeFiles(root: string): (file: string) => boolean {
  try {
    const config = readEnforcementConfig(root);
    return (file) => enforcedLanguageOf(file, config) !== undefined;
  } catch {
    return () => true;
  }
}

/** A model of the touched chokepoint invariants alone, which is all the run of an edit's check reads. */
function chokepointModel(root: string, entries: readonly ChokepointEntry[]): SpecModel {
  const folders = [...new Set(entries.map((e) => e.component))];
  const components = folders.map((folder) => ({
    folder,
    invariants: entries.filter((e) => e.component === folder).map((e) => ({ name: e.name, component: folder, enforcements: e.enforcements, latest: e.latest })),
  }));
  return { root, components } as unknown as SpecModel;
}

/** Why an edit or stop that found no loaded server checked nothing when none could be started: no later stop would make the check either. */
const NONE_STARTED = "no language server was loaded for this project, and none could be started, so nothing checks this edit";
const NONE_STARTED_AT_STOP = "no language server is loaded for this project, and none could be started, so nothing checks these edits";

/** How long a stop waits for a server an edit started to finish loading: tsgo loads in about 2 s on the projects measured, tsserver on a monorepo in 40 s, which the next stop catches. */
const STOP_SERVER_WAIT_MS = 10_000;

/** What an edit's check does when no server is loaded: start one when none listens, wait this long for it, then put the check off. */
interface PutOff {
  /** Whether it started a server: false puts nothing off, since no wait would see one load. */
  start?: (language: string | undefined) => boolean;
  onNoServer?: (language: string | undefined) => NoServerAnswer;
  waitWarmMs?: number;
}

/** What an edit's check keeps of the latency budget for itself once its server has loaded: the check's own reads, measured at well under a second. */
const EDIT_CHECK_RESERVE_MS = 1_000;

/** How long an edit waits for a server it found loading or just started: the latency budget less the hook's time so far and the check's reserve. */
function editServerWaitMs(root: string, startedAt: number | undefined): number {
  const spent = startedAt === undefined ? 0 : Date.now() - startedAt;
  return Math.max(0, latencyBudget(root) * 1000 - spent - EDIT_CHECK_RESERVE_MS);
}

/** Where a session keeps the files whose edit check waited for a language server to load, one file per path so concurrent hooks never rewrite each other's. */
function deferredCheckFolder(root: string, session: string): string {
  return join(root, ".coherence", "lexicon", "sessions", `${fileStemOf(session)}.deferred`);
}

function deferredEntry(root: string, session: string, file: string): string {
  return join(deferredCheckFolder(root, session), `${createHash("sha256").update(file).digest("hex").slice(0, 32)}.json`);
}

function deferredFiles(root: string, session: string): string[] {
  let names: string[];
  try {
    names = readdirSync(deferredCheckFolder(root, session));
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    try {
      const file: unknown = JSON.parse(readFileSync(join(deferredCheckFolder(root, session), name), "utf8"));
      return typeof file === "string" ? [file] : [];
    } catch {
      return [];
    }
  });
}

/** Where a session lists the projects it put an edit check off in: a stop routes by its folder, an edit by its file, so the stop reads this list to drain them all. */
function deferringFolder(session: string): string {
  return join(userCacheDir(), "deferred", fileStemOf(session));
}

function deferringEntry(root: string, session: string): string {
  return join(deferringFolder(session), `${createHash("sha256").update(root).digest("hex").slice(0, 32)}.json`);
}

function deferringProjects(session: string): string[] {
  let names: string[];
  try {
    names = readdirSync(deferringFolder(session));
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    try {
      const root: unknown = JSON.parse(readFileSync(join(deferringFolder(session), name), "utf8"));
      return typeof root === "string" && existsSync(root) ? [root] : [];
    } catch {
      return [];
    }
  });
}

function deferEditCheck(root: string, session: string, files: readonly string[]): void {
  for (const file of files) writeAtomically(deferredEntry(root, session, file), JSON.stringify(file));
  writeAtomically(deferringEntry(root, session), JSON.stringify(root));
}

/** A stop's drain of one project's put-off checks, which drops the project from the session's list once nothing is left there. */
async function drainDeferred(root: string, input: HookInput, options: HookOptions, session: string): Promise<string> {
  const made = await checkDeferredAtStop(root, input, options, session);
  if (deferredFiles(root, session).length === 0) rmSync(deferringEntry(root, session), { force: true });
  return made;
}

function undeferEditCheck(root: string, session: string, files: readonly string[]): void {
  for (const file of files) rmSync(deferredEntry(root, session, file), { force: true });
}

/**
 * The edit checks a session's edits deferred while the language server
 * loaded, made at its stop before the spec is read, so a defect they find is
 * recorded and the stop's spec text reports it (and a subagent stop refuses
 * on it). The stop waits a bounded time for a server still loading; past it a
 * subagent hands its checks to its coordinator's next stop, and a session
 * keeps them for its own.
 */
async function checkDeferredAtStop(root: string, input: HookInput, options: HookOptions, session: string): Promise<string> {
  const stored = deferredFiles(root, session);
  const files = stored.filter((file) => existsSync(join(root, file)));
  undeferEditCheck(root, session, stored.filter((file) => !files.includes(file)));
  if (files.length === 0) return "";
  const found = await touchedInvariants(root, files);
  if (!("model" in found) || found.touched.length === 0) {
    undeferEditCheck(root, session, files);
    return found.said;
  }
  const coordinator = !isMainThread(input) && typeof input.session_id === "string" && input.session_id !== "" ? input.session_id : undefined;
  let unstarted = false;
  const putOff: PutOff = {
    start: (language) => {
      unstarted = options.warm?.(root, language) === false;
      return !unstarted;
    },
    waitWarmMs: options.stopWaitMs ?? STOP_SERVER_WAIT_MS,
    onNoServer: () => {
      // A check no server will make is dropped, said once, rather than kept for stops that would each wait for nothing.
      if (unstarted) {
        undeferEditCheck(root, session, files);
        return { reason: NONE_STARTED_AT_STOP, deferred: false };
      }
      if (coordinator === undefined) return { reason: STILL_LOADING_REASON, deferred: true };
      deferEditCheck(root, coordinator, files);
      undeferEditCheck(root, session, files);
      return { reason: HANDED_ON_REASON, deferred: true };
    },
  };
  const text = found.said + (await checkAtEdit(root, input, options, files, found.model, found.touched, putOff));
  return text.replace(/\bat this edit\b/g, "at an edit before this stop");
}

/** The chokepoint check of the touched invariants at an edit, as text: what it could not check, and any structural defect it found. */
async function checkAtEdit(root: string, input: HookInput, options: HookOptions, files: readonly string[], model: SpecModel, touched: readonly string[], putOff: PutOff): Promise<string> {
  const session = sessionOf(input);
  const agent = agentOf(input);
  let wasPutOff = false;
  const onNoServer = putOff.onNoServer === undefined ? undefined : (language: string | undefined): NoServerAnswer => {
    wasPutOff = true;
    return putOff.onNoServer?.(language) ?? "";
  };
  // The edit's check grades nothing: deriving a state reads the whole model and history, and the floor counts only a full run's grades.
  await startParsers();
  const { performRun } = await import("../enforcement/run.ts");
  const outcome = await performRun(root, { session: session ?? "unknown-session", agent, form: "chokepoint", invariants: [...touched], model, adapter: options.adapter, refresh: [...files], grade: false, occasion: "edit", onNoServer, waitWarmMs: putOff.waitWarmMs, startServer: putOff.start });
  // A check made answers for every earlier edit of the same files that was put off, so a stop does not report it again.
  if (!wasPutOff && session !== undefined) undeferEditCheck(root, session, files);
  if (outcome.instrumentReason !== undefined) options.onEditCheck?.({ checked: 0, failed: [], unchecked: touched.length, reason: outcome.instrumentReason });
  if (outcome.instrumentReason !== undefined) return `Coherence could not check ${touched.length} chokepoint invariant${touched.length === 1 ? "" : "s"} at this edit: ${outcome.instrumentReason}\n`;
  const failed = outcome.details.filter((d) => d.entry.verdict === "fail");
  // A check the instrument could not make is said, never silent: a quiet not-run would read as a clean edit. A value written as prose is the spec's own lack, reported by spec --check instead.
  const unchecked = outcome.details.filter((d) => d.entry.verdict === "not run" && !/\bis prose\b/.test(d.entry.reason));
  options.onEditCheck?.({
    checked: outcome.details.filter((d) => d.entry.verdict === "pass" || d.entry.verdict === "fail").length,
    failed: failed.map((d) => ({ invariant: `${d.entry.component}/${d.entry.name}`, ...(d.entry.bypasses[0] === undefined ? {} : { bypass: `${d.entry.bypasses[0].file}:${d.entry.bypasses[0].line} in ${d.entry.bypasses[0].symbol}` }) })),
    unchecked: unchecked.length,
  });
  const uncheckedText = unchecked.length === 0 ? "" : `Coherence could not check ${unchecked.length} chokepoint invariant${unchecked.length === 1 ? "" : "s"} at this edit:\n${unchecked.map((d) => `  ○ ${d.entry.component}/${d.entry.name}: ${d.entry.reason}`).join("\n")}\n`;
  if (failed.length === 0) return uncheckedText;
  const cli = await cliName(root);
  const lines = [`Structural defect revealed at this edit (${files.join(", ")}); recorded in ${outcome.file ?? "the run"}:`];
  for (const d of failed) {
    const e = d.entry;
    const here = e.bypasses.filter((b) => files.includes(b.file));
    const elsewhere = e.bypasses.length - here.length;
    lines.push(`✕ ${e.component}/${e.name} — chokepoint ${d.chokepoint?.input.chokepoint ?? ""} protects ${d.chokepoint?.input.protects ?? ""}: ${e.grade ?? "broken"}`);
    for (const b of here) lines.push(`    bypass ${b.file}:${b.line} in ${b.symbol} (this edit${b.checker === undefined ? "" : `; ${b.checker}`})`);
    if (elsewhere > 0) lines.push(`    ${elsewhere} bypass${elsewhere === 1 ? "" : "es"} elsewhere: ${e.bypasses.filter((b) => !files.includes(b.file)).map((b) => `${b.file}:${b.line} in ${b.symbol}`).join(", ")}`);
    if (e.bypasses.length === 0) lines.push(`    ${e.reason}`);
  }
  lines.push("Two honest options: route the reference through the chokepoint, or escalate a retirement for a human, who must acknowledge it:");
  lines.push(`  ${cli} escalate "retire <invariant>" --because "<what changed and why the chokepoint no longer holds>" --session ${session} --agent ${agent}`);
  lines.push("The invariant stays in force, and alarming, until a person acknowledges.");
  return uncheckedText + lines.join("\n") + "\n";
}

/**
 * What orient knows of the spec gaps: the gaps now, when the recorded reading
 * still describes the tree, and the fingerprint it was checked against; when
 * it does not, the gaps as the last reading had them with the current spec
 * (`last`, undefined when none was ever kept) and whether a refresh is under way.
 */
export interface GapReading {
  fingerprint: string | undefined;
  now: (GapState & { at: string }) | undefined;
  last?: (GapState & { at: string }) | undefined;
  refreshing?: boolean;
}

/**
 * The longest a session start waits for a refresh of this very tree that the
 * last reading's duration says is nearly done: well inside the 60 s hook
 * timeout with the rest of the start's work (df-84db9e4f).
 */
export const START_WAIT_MS = 15_000;

/**
 * Whether any declared entrance could be a gap: one that declares no
 * control: none and carries untrusted work in, its trust unknown (undeclared,
 * which a crossing may still derive) or a level outside the system's control
 * or declared nowhere. Without one, no reading is worth starting.
 */
export function mayHaveGaps(root: string, given?: SpecModel): boolean {
  const model = given ?? specModelOrNull(root);
  if ("error" in model) return false;
  const trusted = new Set(model.trustLevels.filter((l) => !l.outside).map((l) => l.name));
  return model.components.some((c) => c.entrances.some((e) => e.noControl === undefined && (e.trust === undefined || !trusted.has(e.trust))));
}

/**
 * The gaps as orient reads them: `now` from a reading that still describes
 * the tree; else `last`, the last reading's gaps with the current spec, less
 * those it visibly closes. Cheap: a content fingerprint and a parse. With
 * `waitMs`, a stale reading first waits that long at most for a refresh of
 * this tree the last reading's duration says is nearly done.
 */
export async function gapReading(root: string, options: { waitMs?: number } = {}): Promise<GapReading> {
  if (!mayHaveGaps(root)) return { fingerprint: undefined, now: undefined };
  try {
    const [{ awaitRefresh, currentGaps, lastGaps, structureFingerprint }, { refreshUnderWay }] = await Promise.all([import("../readings/scope/gaps.ts"), import("../structure/refresh.ts")]);
    const model = loadedSpecModel(root);
    const fingerprint = structureFingerprint(root, model);
    const now = currentGaps(root, fingerprint, model) ?? (options.waitMs ? await awaitRefresh(root, fingerprint, options.waitMs) : undefined);
    if (now !== undefined) return { fingerprint, now };
    return { fingerprint, now: undefined, last: lastGaps(root), refreshing: refreshUnderWay(root) !== undefined };
  } catch {
    return { fingerprint: undefined, now: undefined };
  }
}

/**
 * Orient's gap line under the spec block, and the entrance coverage line
 * beneath it, or nothing. The coverage line is detected now (undeclared.ts),
 * so it needs neither a reading nor an entrance that could be a gap.
 */
export async function gapBlock(root: string, reading?: GapReading): Promise<string> {
  const gaps = reading ?? (await gapReading(root));
  const cli = await cliName(root);
  const { orientGapText, readGapBaseline, unreadGapText } = await import("../readings/scope/gaps.ts");
  const { orientUndeclaredText, undeclaredNow } = await import("../structure/index.ts");
  let text = "";
  if (gaps.fingerprint === undefined) text = "";
  else if (gaps.now !== undefined) text = orientGapText(gaps.now, readGapBaseline(root), cli);
  else if (gaps.last !== undefined) text = orientGapText(gaps.last, readGapBaseline(root), cli, { at: gaps.last.at, refreshing: gaps.refreshing === true });
  else text = unreadGapText(cli, gaps.refreshing === true);
  // What the gap count speaks for: one line, the busiest folder of undeclared entrances and the command that proposes them.
  const coverage = orientUndeclaredText(undeclaredNow(root), cli);
  const lines = [text, coverage].filter((line) => line !== "");
  return lines.length === 0 ? "" : `${lines.join("\n")}\n\n`;
}

/**
 * The start injection: escalations (never shortened), what the spec and the
 * work orders owe, the vocabulary at the richest level that leaves the whole
 * under the budget, and the session block. When the escalations alone crowd
 * the budget, the vocabulary steps down to names and then to one line that
 * points at the lexicon command.
 */
export async function startContext(root: string, input: HookInput = {}, report?: Coverage): Promise<string> {
  return (await startReading(root, input, report)).text;
}

/**
 * Which Coherence answers this session, any copy the project could reach at
 * another version, a newer published release, and hooks an earlier
 * Coherence wrote that still look beside the project first: a few short
 * lines above the session block. Reads a handful of small files, never the
 * network.
 */
export async function copyBlock(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const settings = installedRoot(root, env) ?? root;
  const earlier = earlierHookLines(settings);
  return versionBlock(root, await isCoherenceItself(root), env) + (earlier.length === 0 ? "" : earlier.join("\n") + "\n");
}

/** The start injection with how the vocabulary was delivered, so a reading of the hook can say what orient carries. */
export async function startReading(root: string, input: HookInput = {}, report?: Coverage, gaps?: GapReading): Promise<{ text: string; vocabulary: string; delivered: Delivered; coverage: Coverage; journal: JournalRecord[] }> {
  const { coherence, project } = await loadProjectLexicons(root);
  const commands=await cliName(root);
  // The hand lists come from the last mirror reading kept, never one taken here (recorded.ts).
  const journal = loadJournal(root).records;
  // What other sessions settled and left open, which this one did not see happen, rides after the work it owns.
  const carried = carryBlock(journal, loadOrders(root), sessionOf(input), commands);
  const head = escalationBlock(root) + pluginRefusalBlock(root) + specBlock(root) + (await boundaryBlock(root)) + languageNoticeBlock(root) + hookLatencyOrientText(root) + (await gapBlock(root, gaps)) + mirrorBlock(root, commands) + workBlock(root, input) + carried;
  const { attentionText, lexiconCoverage } = await import("../lexicon/work.ts");
  const reading=report ?? await lexiconCoverage(root);
  // The ranked short list, or nothing: a total nobody can act on trains a reader to skip the line.
  const signal=attentionText(reading, commands);
  const coverage=signal ? `\n${signal}\n` : "";
  // The practices ride beside the commands that record them, after the vocabulary.
  const practices = practiceOrientText(root, commands);
  const tail = coverage + (practices === "" ? "" : `\n${practices.trimEnd()}\n`) + `\n${await copyBlock(root)}\n${await sessionBlock(root, input)}`;
  // The vocabulary in the order the journal last named it, so the host's budget trims what the work has not named for longest.
  const own = await isCoherenceItself(root);
  // In an adopter Coherence's own concepts are not delivered, so the journal is read only for the concepts that are.
  const named = lastNamed(journal, [...coherence.concepts.filter((c) => own || c.layer !== undefined), ...(project?.concepts ?? [])]);
  const { text, delivered } = renderCompactWithin(coherence, project, CONTEXT_BUDGET - head.length - tail.length, await cliName(root), own, pluginsInUse(root, coherence), named, VOCABULARY_TOKENS);
  // A project with nothing to say before its vocabulary, and no vocabulary yet, opens on what follows, not a blank line.
  return { text: (head + text + tail).replace(/^\n+/, ""), vocabulary: text, delivered, coverage: reading, journal };
}

/**
 * The plugins the config names that the registry refuses, each by name with
 * its reason, ahead of the spec block: a refused plugin stops every command
 * that reads the config, so the session hears which and why before anything
 * else. With none refused, one line naming each plugin written for an older
 * pluginApi with what changed since, and one naming each plugin the project
 * brings whose syntax slots will run in this session's hooks. Nothing when
 * the config names no plugins, or none is either.
 */
function pluginRefusalBlock(root: string): string {
  let value: unknown;
  try {
    // The plugins key is the project's own (never a registry's), so its own file alone is read.
    value = readConfigFile(join(root, CONFIG_FILE))?.["plugins"];
  } catch {
    return "";
  }
  if (value === undefined) return "";
  const { plugins, problems } = readPlugins(root, value, CONFIG_FILE, LANGUAGES, coreLanguageOfExtension);
  if (problems.length > 0) return `Plugins refused (${problems.length}); every command that reads the config stops on this until it is fixed:\n${problems.map((p) => `✕ ${p}`).join("\n")}\n\n`;
  const lines: string[] = [];
  // A plugin written for an older interface still loads; what changed since is said once, so its author knows what to update.
  const stale = plugins.filter((p) => p.manifest.pluginApi < PLUGIN_API);
  if (stale.length > 0) lines.push(`Plugins written for an older pluginApi (this Coherence runs ${PLUGIN_API}): ${stale.map((p) => `${p.name} (${p.manifest.pluginApi}; since: ${changesSince(p.manifest.pluginApi).join("; ")})`).join("; ")}.`);
  // A plugin's syntax slots, custom providers, or hook contributors run where the readings/hooks do (d-c18552a9): said once, for the plugins the project brings.
  const hooked = plugins.filter(
    (p) =>
      p.source !== "bundled" &&
      (Object.keys(p.manifest.syntax ?? {}).length > 0 ||
        p.manifest.provides?.mirrors === true ||
        p.manifest.extends === "mirrors" ||
        p.manifest.provides?.boundaries === true ||
        p.manifest.extends === "boundaries" ||
        p.manifest.contributes?.hooks === true),
  );
  if (hooked.length > 0) {
    const slotsFor = (p: (typeof hooked)[number]): string =>
      [
        ...Object.keys(p.manifest.syntax ?? {}),
        ...(p.manifest.provides?.mirrors === true || p.manifest.extends === "mirrors" ? ["mirrors"] : []),
        ...(p.manifest.provides?.boundaries === true || p.manifest.extends === "boundaries" ? ["boundaries"] : []),
        ...(p.manifest.contributes?.hooks === true ? ["hooks"] : []),
      ].join(", ");
    lines.push(`Plugin code in this session's hooks: ${hooked.map((p) => `${p.name} (${p.source}: ${slotsFor(p)})`).join("; ")} runs as a reading reads its language, with the project's privileges.`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n\n`;
}

/**
 * Which plugin layers a session start carries: a plugin's vocabulary is in a
 * session's way only when its surface is in use, a language it provides or
 * extends among the project's, or a via form it proves on some bullet. The
 * rest stays one command away (coherence lexicon prints every layer). With no
 * plugin layer nothing is read: the config and the spec model only when one is.
 */
function pluginsInUse(root: string, coherence: Lexicon): (layer: string) => boolean {
  const layers = coherence.layers ?? [];
  if (layers.length === 0) return () => true;
  let languages: string[] = [];
  try {
    languages = readEnforcementConfig(root).enforced;
  } catch {
    // A config the hook cannot read carries no plugin's vocabulary; the spec block says why.
  }
  const model = layers.some((l) => l.forms.length > 0) ? specModelOrNull(root) : undefined;
  const forms = new Set(model === undefined || "error" in model ? [] : model.components.flatMap((c) => c.invariants.flatMap((i) => i.enforcements.flatMap((e) => (e.form === "totality oracle" ? [viaForm(e.via)?.form] : [])))));
  const used = new Set(layers.filter((l) => l.languages.some((language) => languages.includes(language)) || l.forms.some((form) => forms.has(form))).map((l) => l.name));
  return (layer) => used.has(layer);
}

/** How a term that recurs without a definition is settled, as every vocabulary line says it. */
function declareOrAlias(cli: string): string {
  return `declare each (${cli} lexicon propose declare <term> --definition "<text>" --because "<why>") or map it as an alias of an existing concept`;
}

/**
 * The vocabulary line at an edit or a prompt. An edit names only a use whose
 * sense its own change put at risk: a term it makes recur without a
 * definition is held for regulate, which names the session's together at the
 * stop. A prompt names what no stop has: the terms edits held that a stop
 * never named, and the ones a write no hook saw made recur.
 */
async function vocabularyAtEdit(root: string, changes: ReturnType<typeof coverageChanges>, pending: readonly string[], atEdit: boolean): Promise<string> {
  const cli = await cliName(root);
  const fresh = [...new Set([...pending, ...changes.filter((c) => c.state === "unresolved").map((c) => c.term)])].slice(0, 5);
  const risky = changes.filter((c) => c.state !== "unresolved").slice(0, 3);
  const lines: string[] = [];
  if (fresh.length) lines.push(`Lexicon: no stop has named ${fresh.map((t) => `"${t}"`).join(", ")}, which this session made recur without a definition; ${declareOrAlias(cli)}.`);
  if (risky.length) lines.push(`Lexicon: sense at risk ${atEdit ? "at this edit" : "since the last stop"}: ${risky.map((c) => `${c.term} in ${c.component} (${c.reason.replace(/^sense at risk: /, "")})`).join("; ")}; check it against the definition: ${cli} lexicon review <term>.`);
  return lines.join("\n") + "\n";
}

/**
 * Regulate's vocabulary line: the undefined terms this session introduced,
 * the ones its edits held among them, and the risks no edit has shown yet,
 * named; nothing otherwise. named is the terms the line carries, which the
 * stop marks delivered once the line reached the host.
 */
async function vocabularyAtStop(root: string, reading: Coverage, prior: Record<string, string>): Promise<{ text: string; named: string[] }> {
  const { coverageChanges, introducedCandidates } = await import("../lexicon/work.ts");
  const cli = await cliName(root);
  const introduced = introducedCandidates(reading, prior).slice(0, 5);
  const risky = coverageChanges(reading, prior).filter((c) => c.state !== "unresolved").slice(0, 3);
  const lines: string[] = [];
  if (introduced.length) lines.push(`Lexicon: this session left ${introduced.map((t) => `"${t}"`).join(", ")} recurring without a definition; ${declareOrAlias(cli)}.`);
  if (risky.length) lines.push(`Lexicon: sense at risk: ${risky.map((c) => `${c.term} in ${c.component} (${c.reason.replace(/^sense at risk: /, "")})`).join("; ")}; ${cli} lexicon review <term>.`);
  return { text: lines.join("\n"), named: introduced };
}

/** Whether the event comes from the main thread rather than a subagent. */
function isMainThread(input: HookInput): boolean {
  return ![input.agent_id, input.agentId].some((id) => typeof id === "string" && id !== "");
}

/**
 * The feed for a boundary event: the returns of subagents that stopped since
 * (every record each made), then what peers recorded, less what the returns
 * showed; the text to inject and the advance to commit once it is in the
 * host's hands. The main thread counts a record of its own session under
 * another agent's name as a peer's.
 */
export function feedContext(root: string, input: HookInput): { text: string; commit: () => void } {
  const session = sessionOf(input);
  if (session === undefined) return { text: "", commit: () => {} };
  const returns = returnFeed(root, session);
  const peers = peerFeed(root, session, isMainThread(input) ? agentOf(input) : undefined, returns.ids);
  const text = [returns.text, peers.text].filter((t) => t !== "").join("");
  return { text, commit: text === "" ? () => {} : () => { returns.commit(); peers.commit(); } };
}

export async function checkChanged(root: string, paths: readonly string[]): Promise<CheckReport | undefined> {
  if (paths.length === 0) return undefined;
  const { coherence, project } = await loadProjectLexicons(root);
  const { runCheck } = await import("../lexicon/work.ts");
  return runCheck({ root, paths: [...paths], coherence, project });
}

/** The one door to the warm instrument, as enforcement exports it; a test stands a fake in its place, and production passes none. */
export type WarmDoor = typeof withWarmAdapter;

export interface HookOptions {
  /** The folder the host runs in, which a tool's relative path is written from: the root unless the project is nested below it. */
  host?: string;
  /** An adapter to check with instead of the warm server (tests). */
  adapter?: LanguageAdapter | undefined;
  /**
   * Start a Structure reading in the background when the recorded one is
   * stale or absent. The command line passes STRUCTURE_REFRESH; absent (a
   * test), nothing is started.
   */
  refresh?: ((root: string, fingerprint: string) => void | Promise<unknown>) | undefined;
  /** The door to the warm instrument; enforcement's own by default. */
  door?: WarmDoor | undefined;
  /** How long a session start may wait for a nearly done refresh; START_WAIT_MS by default. */
  startWaitMs?: number | undefined;
  /** How long a stop waits for a server an edit started; STOP_SERVER_WAIT_MS by default. */
  stopWaitMs?: number | undefined;
  /** How long an edit waits for a server it started or found loading; what is left of the latency budget by default. */
  editWaitMs?: number | undefined;
  /**
   * Start one language's instrument without waiting for it, called by an
   * edit that needs it and finds none loaded, so a session that never edits a
   * chokepoint's code starts no language server. Returns whether it started
   * one: an edit or stop whose warm-up started nothing puts no check off. The
   * command line passes WARM_UP; absent (a test), the edit's check starts the
   * server itself.
   */
  warm?: ((root: string, language?: string) => boolean) | undefined;
  /** When the hook's process started (epoch ms), so a call's time counts loading the code; the call's own start when absent. */
  startedAt?: number | undefined;
  /**
   * Start the detached telemetry flush at a session start and a stop, once
   * the answer is made, never waited on. The command line passes startTelemetry, which starts nothing
   * unless the user opted in; absent (a test), nothing is started.
   */
  telemetry?: ((root: string, event: string, input: HookInput) => void) | undefined;
  /**
   * Start the detached check of the newest published version at a session
   * start, once the answer is made, never waited on. The command line passes
   * startUpdateCheck, which asks at most once a day; absent (a test), nothing is started.
   */
  updateCheck?: ((root: string, event: string) => void) | undefined;
  /**
   * Start the detached mirror reading at a session start and a stop, once the
   * answer is made, never waited on: the hook never takes one. The command
   * line passes MIRROR_REFRESH; absent (a test), nothing is started.
   */
  mirrors?: ((root: string) => void) | undefined;
  /**
   * Start the session's read-trace snapshot detached at a stop, never waited
   * on: the stop reports the newest one already recorded. The command line
   * passes ECONOMY_SNAPSHOT; absent (a test), the stop takes it in-process.
   * An empty patch is always taken in-process: it predicts nothing, so it needs no instrument.
   */
  snapshot?: ((root: string, session: string, fingerprint: string) => void) | undefined;
  /**
   * Told the verdict of an edit's chokepoint check as data, besides the text
   * the agent reads: the warm hook process (hook-serve.ts) hands it to a host
   * that marks the tool call's row for the user. Absent (the command line), nothing is told.
   */
  onEditCheck?: ((verdict: EditVerdict) => void) | undefined;
  /**
   * Optional pluggable hook contributor pipeline. When set, `runHook` runs ONLY
   * these contributors in order while preserving root confinement
   * (OUTSIDE_ROOT_EXIT), work metering, hook voice, commit-after-write, Stop
   * deduplication/carry-over, and SubagentStop refusal (REFUSE_EXIT). Absent
   * (the default), `runHook` runs `DEFAULT_CONTRIBUTORS`.
   */
  contributors?: readonly HookContributor[] | undefined;
  /** Whole-hook deadline across all contributors in milliseconds (default 50000, inside the 60 s host kill limit; <= 0 disables). */
  deadlineMs?: number | undefined;
  /** Optional per-contributor timeout cap in milliseconds (capped by `deadlineMs`; <= 0 disables). */
  contributorTimeoutMs?: number | undefined;
}

/** One candidate file write resolved relative to the project root. */
export interface ContributorWrite {
  file: string;
  text: string;
}

/** Context handed to each matching `HookContributor` during a hook event. */
export interface ContributorContext {
  event: HookEvent;
  root: string;
  host: string;
  /** The working directory received on stdin (may be a subdirectory of `root`). */
  given: string;
  session: string | undefined;
  input: HookInput;
  options: HookOptions;
  startedAt: number;
  /** Additional project roots when a stop sits above several nested projects. */
  extraProjects: readonly string[];
  writtenFiles: readonly string[];
  /** Lazily computed candidate file writes for tool events (zero work when unread). */
  readonly writtenTexts: readonly ContributorWrite[];
  /** Aborted when this contributor's timeout or the whole-hook deadline elapses so async work can cancel cleanly. */
  signal: AbortSignal;
  /** Memoized git working-tree change listing (shared across contributors in one hook invocation). */
  changed: () => Promise<ChangedFiles>;
  /** Memoized `unable` records for this session (shared across contributors in one hook invocation). */
  walls: () => readonly Unable[];
  /** Memoized CLI invocation spelling for this project. */
  cli: () => Promise<string>;
  /** Memoized spec model (or error) shared across contributors in one hook invocation. */
  model: () => SpecModel | { error: string };
  /** Drop the cached spec model after a contributor appends a new run or edits specs. */
  invalidateModel: () => void;
  /** Whether another contributor with `id` is registered in this hook run. */
  hasContributor: (id: string) => boolean;
  /** Claim the single `Changed files: not known (...)` line per hook run so multiple contributors never duplicate it. */
  reportChangedFailure: (failure: string, note: string) => string | undefined;
}

/** What a contributor emits for a hook event. */
export interface ContributorResult {
  /** Injected into `hookSpecificOutput.additionalContext` (or Stop `systemMessage` shown to the user). */
  context?: string | undefined;
  /** Advisory report line (never refuses a stop). */
  advisory?: string | undefined;
  /** Refusal reason (exits 2 on `SubagentStop` when `!input.stop_hook_active`, advisory otherwise). */
  refuse?: string | undefined;
  /** When true on `Stop` (and `!input.stop_hook_active`), blocks the stop once with `{ decision: "block" }`. */
  blockStop?: boolean | undefined;
  /** State advance executed only after stdout has been written to the host (suppressed by `voice.override` unless `commitAlways` is true). */
  commit?: (() => void) | undefined;
  /** Run `commit` even when a hook voice override replaces or silences stdout (used by session initialization). */
  commitAlways?: boolean | undefined;
}

/** One composable hook participant. */
export interface HookContributor {
  readonly id: string;
  readonly events: readonly HookEvent[];
  /**
   * When true, a throw or timeout from this contributor at `SubagentStop` fails
   * closed (refuses once) so a refusal it carried cannot be dropped silently.
   * Advisory contributors leave this false/unset so their failures stay advisory
   * and never refuse a stop (preserving the rule that gaps, undeclared entrances,
   * economy, latency, and Mirrors advice never refuse).
   */
  readonly enforces?: boolean | undefined;
  /** Optional per-event ordering priority (lower runs earlier; ties keep array order; defaults to 0). */
  readonly priority?: Partial<Record<HookEvent, number>> | undefined;
  run(ctx: ContributorContext): Promise<ContributorResult | void> | ContributorResult | void;
}

/** Function returned by `createHookRunner`. */
export type HookRunner = (
  event: HookEvent,
  input: HookInput,
  root: string,
  options?: Omit<HookOptions, "contributors">,
) => Promise<HookResult>;

const START_EVENT_LIST: readonly HookEvent[] = [...START_EVENTS] as HookEvent[];
const TOOL_EVENT_LIST: readonly HookEvent[] = [...TOOL_HOOKS] as HookEvent[];
const STOP_EVENT_LIST: readonly HookEvent[] = ["Stop", "SubagentStop"];

/** Whole-hook deadline across all contributors (50 s, inside the 60 s host hook timeout so Coherence always flushes before SIGKILL). */
const DEFAULT_HOOK_DEADLINE_MS = 50_000;

/**
 * Session orientation contributor (`SessionStart` / `SubagentStart`):
 * loads vocabulary, gap reading, orient text, opens the peer feed, marks
 * subagent start, and commits session state files, vocabulary baseline,
 * carry-over decisions, and initial session gaps.
 */
const orientContributor: HookContributor = {
  id: "orient",
  events: START_EVENT_LIST,
  async run(ctx) {
    await startParsers();
    const vocabulary = await startVocabulary(ctx.root);
    const reading = vocabulary.reading;
    // Only a session start waits, and only for a refresh of this tree that is nearly done; a subagent starts at once.
    let gaps = await gapReading(ctx.root, ctx.event === "SessionStart" ? { waitMs: ctx.options.startWaitMs ?? START_WAIT_MS } : {});
    // A stale or absent reading starts one in the background (a no-op while one of this tree runs), then orient reads the last one, labeled.
    if (ctx.event === "SessionStart" && gaps.now === undefined && gaps.fingerprint !== undefined) {
      await ctx.options.refresh?.(ctx.root, gaps.fingerprint);
      const { refreshUnderWay } = await import("../structure/refresh.ts");
      gaps = { ...gaps, refreshing: refreshUnderWay(ctx.root) !== undefined };
    }
    const start = await startReading(ctx.root, ctx.input, reading, gaps);
    const { saveSessionGaps } = await import("../readings/scope/gaps.ts");
    if (ctx.session !== undefined) openFeed(ctx.root, ctx.session);
    if (ctx.event === "SubagentStart" && ctx.session !== undefined && !isMainThread(ctx.input)) markChildStart(ctx.root, ctx.session);
    const session = ctx.session;
    const commit =
      session === undefined
        ? undefined
        : (): void => {
            if (ctx.event === "SessionStart") keepStateFiles(ctx.root);
            vocabulary.keepBaseline(session);
            keepPlaced(ctx.root, session, start.journal);
            const found = gaps.now ?? gaps.last;
            if (found !== undefined) saveSessionGaps(ctx.root, session, found);
          };
    return { context: start.text, ...(commit === undefined ? {} : { commit, commitAlways: true }) };
  },
};

/**
 * Stop preparation contributor: overlaps tree-sitter WASM initialization with
 * git change listing and starts the background structure refresh at `Stop`.
 */
const stopPrepContributor: HookContributor = {
  id: "stop-prep",
  events: STOP_EVENT_LIST,
  async run(ctx) {
    const parsers = startParsers();
    if (ctx.event === "Stop") {
      await parsers;
      await refreshAtStop(ctx.root, ctx.options);
    }
    // Kick off git changed-file listing while parsers finish warming.
    const changed = ctx.changed();
    await Promise.all([parsers, changed]);
  },
};

/** Reports a git changed-file listing failure once at the top of `Stop` / `SubagentStop`. */
const changedStatusContributor: HookContributor = {
  id: "changed-status",
  events: STOP_EVENT_LIST,
  async run(ctx) {
    const changed = await ctx.changed();
    if (changed.failure === undefined) return;
    const line = ctx.reportChangedFailure(changed.failure, "the lexicon check ran over nothing (and changed-file spec and boundary checks did too)");
    return line === undefined ? undefined : { advisory: line };
  },
};

/** Delivers carried-over `Stop` output into the following `UserPromptSubmit` so the agent reads it. */
const regulateCarryContributor: HookContributor = {
  id: "regulate-carry",
  events: ["UserPromptSubmit"],
  run(ctx) {
    if (ctx.session === undefined) return;
    const fromStop = carried(ctx.root, ctx.session);
    if (fromStop === undefined) return;
    const session = ctx.session;
    const text = `At your last stop (shown to the user, not to you), ${fromStop.replace(/^Regulate \(Stop\):\n/, "regulate said:\n")}`;
    return { context: text, commit: () => dropCarry(ctx.root, session) };
  },
};

/** Records per-session read and write traces on `PostToolUse` for economy readings. */
const traceContributor: HookContributor = {
  id: "trace",
  events: ["PostToolUse"],
  priority: { PostToolUse: -1 },
  run(ctx) {
    if (ctx.session === undefined) return;
    recordReadTrace(ctx.root, ctx.session, ctx.input);
    recordWriteTrace(ctx.root, ctx.session, [...ctx.writtenFiles]);
  },
};

/** Peer feed delivered on `UserPromptSubmit` and `PostToolUse`; cursor advances only after stdout write. */
const feedContributor: HookContributor = {
  id: "feed",
  events: ["UserPromptSubmit", "PostToolUse"],
  priority: { PostToolUse: -1 },
  run(ctx) {
    const feed = feedContext(ctx.root, ctx.input);
    return feed.text === "" ? undefined : { context: feed.text, commit: feed.commit };
  },
};

/** Chokepoint revelation at `PostToolUse` and deferred-check draining across projects at `Stop` / `SubagentStop`. */
const editChokepointsContributor: HookContributor = {
  id: "edit-chokepoints",
  events: ["PostToolUse", ...STOP_EVENT_LIST],
  priority: { PostToolUse: -1 },
  async run(ctx) {
    if (ctx.event === "PostToolUse") {
      const edit = await editContext(ctx.root, ctx.input, { ...ctx.options, host: ctx.host, startedAt: ctx.startedAt });
      return edit === "" ? undefined : { context: edit };
    }
    if (ctx.session === undefined) return;
    const session = ctx.session;
    const entered = [...new Set([...ctx.extraProjects, ...deferringProjects(session)])].filter((project) => project !== ctx.root);
    const [hereText = "", ...elsewhereTexts] = await Promise.all([
      drainDeferred(ctx.root, ctx.input, ctx.options, session),
      ...entered.map(async (project) => {
        const made = await drainDeferred(project, ctx.input, ctx.options, session);
        return made === "" ? "" : `In ${project}:\n${made}`;
      }),
    ]);
    const deferredText = hereText + elsewhereTexts.join("");
    if (deferredText === "") return;
    // A check made here may have recorded a run, which specStopText below must read fresh.
    ctx.invalidateModel();
    return { advisory: deferredText.trimEnd() };
  },
};

/**
 * Spec-at-edit contributor:
 * - `PostToolUse`: re-parses written `.spec.md` / `.practice.md` files alone and reports
 *   problems immediately.
 */
export const specAtEditContributor: HookContributor = {
  id: "spec-at-edit",
  events: ["PostToolUse"],
  priority: { PostToolUse: -1 },
  async run(ctx) {
    if (ctx.writtenFiles.length === 0) return;
    const { specAlarm } = await import("./spec-at-edit.ts");
    const alarm = specAlarm(ctx.root, [...ctx.writtenFiles], ctx.session, await ctx.cli());
    if (alarm.text === "") {
      alarm.commit();
      return;
    }
    return { context: alarm.text, commit: alarm.commit };
  },
};

/**
 * Lexicon check contributor:
 * - `Stop` / `SubagentStop`: checks changed files for rejected names and unknown nouns;
 *   unexcused rejected names refuse `SubagentStop`.
 */
export const lexiconCheckContributor: HookContributor = {
  id: "lexicon-check",
  events: STOP_EVENT_LIST,
  enforces: true,
  async run(ctx) {
    const changed = await ctx.changed();
    if (changed.failure !== undefined) {
      const line = ctx.reportChangedFailure(changed.failure, "the lexicon check ran over nothing");
      return line === undefined ? undefined : { advisory: line };
    }
    const report = await checkChanged(ctx.root, changed.files);
    const lexicon = await lexiconStopText(report, ctx.walls());
    if (lexicon.text === "") return;
    const formatted = `Lexicon check:\n${lexicon.text}`;
    return lexicon.owed > 0 ? { refuse: formatted } : { advisory: formatted };
  },
};

/** Spec problems and structural defects at `Stop` / `SubagentStop`; unexcused owed items refuse `SubagentStop`. */
const specStopContributor: HookContributor = {
  id: "spec-stop",
  events: STOP_EVENT_LIST,
  enforces: true,
  async run(ctx) {
    const changed = await ctx.changed();
    const spec = specStopText(ctx.root, changed.files, ctx.walls());
    if (spec.text === "") return;
    const formatted = `Spec:\n${spec.text}`;
    return spec.owed > 0 ? { refuse: formatted } : { advisory: formatted };
  },
};

/** Delivers practices whose trigger fires before a tool executes (`PreToolUse`). */
const practicePreContributor: HookContributor = {
  id: "practice-pre",
  events: ["PreToolUse"],
  priority: { PreToolUse: -3 },
  async run(ctx) {
    const cli = await ctx.cli();
    const practice = await withLazyParsers(() =>
      practiceContext(ctx.root, ctx.session, toolUseOf(ctx.input, [...ctx.writtenFiles]), cli, agentOf(ctx.input), undefined, ctx.given),
    );
    return practice.text === "" ? undefined : { context: practice.text, commit: practice.commit };
  },
};

/** Surfaces prior sessions' decisions placed on the files about to be edited (`PreToolUse`). */
const carryOverContributor: HookContributor = {
  id: "carry-over",
  events: ["PreToolUse"],
  priority: { PreToolUse: -2 },
  async run(ctx) {
    const near = decisionsNear(ctx.root, ctx.session, [...ctx.writtenFiles], await ctx.cli());
    return near.text === "" ? undefined : { context: near.text, commit: near.commit };
  },
};

/**
 * Component boundary contributor:
 * - `SessionStart`: seeds the boundary hook cache and emits declared layer/surface summary (when `orient` is not present).
 * - `PreToolUse`: flags incoming imports violating cycles, layers, or `exposes:`.
 * - `PostToolUse`: re-checks written files on disk and invalidates cache on spec/config edits.
 * - `Stop` / `SubagentStop`: checks changed files via `analyzeBoundaries` and refuses unbaselined violations on `SubagentStop`.
 */
export const boundariesContributor: HookContributor = {
  id: "boundaries",
  events: ["SessionStart", ...TOOL_EVENT_LIST, ...STOP_EVENT_LIST],
  enforces: true,
  priority: { SessionStart: -1, PostToolUse: -1 },
  async run(ctx) {
    if (ctx.event === "SessionStart") {
      await startParsers();
      await seedBoundaryCache(ctx.root);
      if (ctx.hasContributor("orient")) return;
      const context = await boundaryBlock(ctx.root);
      return context === "" ? undefined : { context };
    }
    if (ctx.event === "PreToolUse") {
      if (ctx.writtenFiles.length === 0 && ctx.writtenTexts.length === 0) return;
      const before = await boundaryBeforeWrite(ctx.root, ctx.input, ctx.host, ctx.session);
      return before.text === "" ? undefined : { context: before.text, commit: before.commit };
    }
    if (ctx.event === "PostToolUse") {
      if (ctx.writtenFiles.length === 0) return;
      const context = await boundaryAfterWrite(ctx.root, [...ctx.writtenFiles]);
      return context === "" ? undefined : { context };
    }
    const parsers = startParsers();
    const changed = await ctx.changed();
    if (changed.failure !== undefined) {
      const line = ctx.reportChangedFailure(changed.failure, "the boundary check ran over nothing");
      return line === undefined ? undefined : { advisory: line };
    }
    await parsers;
    const heldModel = ctx.model();
    if ("error" in heldModel && ctx.hasContributor("spec-stop")) return;
    const boundary = await boundaryStopText(ctx.root, changed.files, ctx.walls(), "error" in heldModel ? undefined : heldModel);
    if (boundary.text === "") return;
    const formatted = `Boundaries:\n${boundary.text}`;
    return boundary.owed > 0 ? { refuse: formatted } : { advisory: formatted };
  },
};

/** Declared mirror hand-list alarms at `PostToolUse` and watched-file index refresh at start/stop. */
const mirrorAlarmContributor: HookContributor = {
  id: "mirror-alarm",
  events: [...START_EVENT_LIST, "PostToolUse", ...STOP_EVENT_LIST],
  priority: { PostToolUse: -1 },
  async run(ctx) {
    if (ctx.event !== "PostToolUse") {
      await keepMirrorsFromModel(ctx.root);
      return;
    }
    if (ctx.writtenFiles.length === 0) return;
    const { mirrorAlarm } = await import("./mirrors.ts");
    const mirror = await withLazyParsers(() => mirrorAlarm(ctx.root, [...ctx.writtenFiles], ctx.session));
    if (mirror.text === "") {
      mirror.commit();
      return;
    }
    return { context: mirror.text, commit: mirror.commit };
  },
};

/** Active work-order reminder at `Stop` / `SubagentStop`. */
const workStopContributor: HookContributor = {
  id: "work",
  events: STOP_EVENT_LIST,
  run(ctx) {
    const workText = workStopText(ctx.root, ctx.input);
    return workText === "" ? undefined : { advisory: `Work:\n${workText}` };
  },
};

/** Incremental vocabulary coverage on `UserPromptSubmit`, `PostToolUse`, and `Stop` / `SubagentStop`. */
const vocabularyContributor: HookContributor = {
  id: "vocabulary",
  events: ["UserPromptSubmit", "PostToolUse", ...STOP_EVENT_LIST],
  async run(ctx) {
    if (ctx.event === "Stop" || ctx.event === "SubagentStop") {
      if (ctx.session === undefined) return;
      const session = ctx.session;
      const { baselinePath, currentReading, deliverCandidates, priorBaseline } = await import("../lexicon/work.ts");
      const reading = existsSync(baselinePath(ctx.root, session)) ? await currentReading(ctx.root, await loadProjectLexicons(ctx.root)) : undefined;
      const coverage = reading ? await vocabularyAtStop(ctx.root, reading, priorBaseline(ctx.root, session)) : { text: "", named: [] };
      const commit = coverage.named.length > 0 ? (): void => deliverCandidates(ctx.root, session, coverage.named) : undefined;
      if (coverage.text === "" && commit === undefined) return;
      return { ...(coverage.text === "" ? {} : { advisory: coverage.text }), ...(commit === undefined ? {} : { commit }) };
    }
    if (ctx.event === "PostToolUse" && ctx.writtenFiles.length === 0) return;
    if (ctx.session === undefined) return;
    const session = ctx.session;
    const tree = ctx.event === "UserPromptSubmit" ? await treeKey(ctx.root) : undefined;
    const lexiconWork = await import("../lexicon/work.ts");
    if (!existsSync(lexiconWork.baselinePath(ctx.root, session))) return;
    let changes: { term: string; component: string; evidence: string; state: string; reason: string }[] = [];
    let pending: string[] = [];
    let keep = (): void => {};
    let vocabularyNote = "";
    if (ctx.event === "PostToolUse") {
      const { coverageChanges, currentReading, editVocabulary, heldCandidates, holdCandidates, keptReading, priorBaseline, saveBaseline } = lexiconWork;
      const layers = await loadProjectLexicons(ctx.root);
      const prior = priorBaseline(ctx.root, session);
      let edited: Awaited<ReturnType<typeof editVocabulary>>;
      try {
        edited = await editVocabulary(ctx.root, layers, [...ctx.writtenFiles], heldCandidates(prior));
      } catch (error) {
        edited = { unavailable: `its kept vocabulary could not be read (${error instanceof Error ? error.message : String(error)})` };
      }
      if ("changes" in edited) {
        changes = edited.changes.filter((c) => c.state !== "unresolved");
        holdCandidates(ctx.root, session, edited.changes.filter((c) => c.state === "unresolved").map((c) => c.term));
        if (changes.length === 0) edited.keep();
        else keep = edited.keep;
      } else {
        const treeMoved = "treeMoved" in edited && edited.treeMoved === true;
        if (edited.unavailable !== undefined) vocabularyNote = `Lexicon: ${treeMoved ? "read again" : "read in full"} at this edit: ${edited.unavailable}.`;
        const full = treeMoved ? await currentReading(ctx.root, layers) : await keptReading(ctx.root, layers);
        const found = coverageChanges(full, prior);
        changes = found.filter((c) => c.state !== "unresolved");
        holdCandidates(ctx.root, session, found.filter((c) => c.state === "unresolved").map((c) => c.term));
        keep = () => saveBaseline(ctx.root, session, full);
        if (changes.length === 0) keep();
      }
    } else {
      const { coverageChanges, currentReading, introducedCandidates, pendingCandidates, priorBaseline, saveBaseline } = lexiconWork;
      const held = pendingCandidates(ctx.root, session);
      pending = held.terms;
      if (held.unreadable !== undefined) {
        vocabularyNote = `Lexicon: the terms this session's edits held for the stop could not be read (${held.unreadable}); ${await ctx.cli()} lexicon coverage names what recurs without a definition.`;
      }
      if (tree === undefined || tree !== lastTreeKey(ctx.root, session)) {
        const prior = priorBaseline(ctx.root, session);
        const full = await currentReading(ctx.root, await loadProjectLexicons(ctx.root));
        if (tree !== undefined) keepTreeKey(ctx.root, session, tree);
        keep = () => saveBaseline(ctx.root, session, full);
        changes = coverageChanges(full, prior);
        const owed = new Set(introducedCandidates(full, prior));
        pending = pending.filter((term) => owed.has(term));
      }
    }
    const vocabulary = changes.length || pending.length ? await vocabularyAtEdit(ctx.root, changes, pending, ctx.event === "PostToolUse") : "";
    const text = [vocabularyNote, vocabulary].filter(Boolean).join("\n");
    if (text === "") return;
    const commit =
      changes.length > 0 || pending.length > 0
        ? (): void => {
            if (changes.length > 0) keep();
            if (pending.length > 0) lexiconWork.deliverCandidates(ctx.root, session, pending);
          }
        : undefined;
    return { context: text, ...(commit === undefined ? {} : { commit }) };
  },
};

/** Advisory spec-gap report over changed files at `Stop` / `SubagentStop`. */
const gapsContributor: HookContributor = {
  id: "gaps",
  events: STOP_EVENT_LIST,
  async run(ctx) {
    const changed = await ctx.changed();
    const gapText = await gapStopText(ctx.root, ctx.input, changed.files);
    return gapText === "" ? undefined : { advisory: gapText };
  },
};

/** Advisory undeclared-entrance report over changed files at `Stop` / `SubagentStop`. */
const undeclaredContributor: HookContributor = {
  id: "undeclared",
  events: STOP_EVENT_LIST,
  async run(ctx) {
    const changed = await ctx.changed();
    const undeclaredText = await undeclaredStopText(ctx.root, changed.files);
    return undeclaredText === "" ? undefined : { advisory: undeclaredText };
  },
};

/** Reminds about practices that fired this session without an enactment or closing record at `Stop` / `SubagentStop`. */
const practiceStopContributor: HookContributor = {
  id: "practice-stop",
  events: STOP_EVENT_LIST,
  async run(ctx) {
    const heldModel = ctx.model();
    const practiceText = practiceStopText(ctx.root, ctx.session, await ctx.cli(), agentOf(ctx.input), "error" in heldModel ? undefined : heldModel);
    return practiceText === "" ? undefined : { advisory: practiceText };
  },
};

/** Captures the read/write trace snapshot and emits advisory economy lines at `Stop` / `SubagentStop`. */
const economyContributor: HookContributor = {
  id: "economy",
  events: STOP_EVENT_LIST,
  async run(ctx) {
    const patch = ctx.session ? sessionPatch(ctx.root, ctx.session) : [];
    const fingerprint = ctx.session ? patchFingerprint(ctx.root, patch, filesRead(ctx.root, ctx.session).length) : undefined;
    if (ctx.session && fingerprint !== undefined) await snapshotAtStop(ctx.root, ctx.session, patch, fingerprint, ctx.options);
    const snapshot = ctx.session ? lastSnapshot(ctx.root, ctx.session) : undefined;
    const economyText = economyStopText(snapshot, fingerprint);
    return economyText === "" ? undefined : { advisory: economyText };
  },
};

/** Advisory hook latency budget line at `Stop` / `SubagentStop`. */
const latencyContributor: HookContributor = {
  id: "latency",
  events: STOP_EVENT_LIST,
  run(ctx) {
    const latencyText = hookLatencyStopText(ctx.root, ctx.session);
    return latencyText === "" ? undefined : { advisory: latencyText };
  },
};

/**
 * Mirrors write-time advice contributor (always advisory, zero parser startup):
 * - `PreToolUse`: looks incoming writes up against `.coherence/mirrors/advice.json`.
 * - `PostToolUse`: folds written homes into the session overlay (or advises after shell writes).
 * - `Stop` / `SubagentStop`: summarizes facts written more than once and tuning proposals.
 */
export const mirrorsAdviceContributor: HookContributor = {
  id: "mirrors-advice",
  events: [...TOOL_EVENT_LIST, ...STOP_EVENT_LIST],
  priority: { PreToolUse: -1, PostToolUse: -1 },
  async run(ctx) {
    if (ctx.event === "PreToolUse") {
      if (ctx.writtenFiles.length === 0 && ctx.writtenTexts.length === 0) return;
      const advised = await adviceBeforeWrite(ctx.root, ctx.session, ctx.input, ctx.host);
      return advised.text === "" ? undefined : { context: advised.text, commit: advised.commit };
    }
    if (ctx.event === "PostToolUse") {
      if (writerNaming(ctx.input.tool_name) === "command") {
        const advised = await adviceAfterShell(ctx.root, ctx.session);
        return advised.text === "" ? undefined : { context: advised.text, commit: advised.commit };
      }
      if (ctx.writtenFiles.length > 0) await foldAfterWrite(ctx.root, ctx.session, [...ctx.writtenFiles]);
      return;
    }
    if (ctx.session === undefined) return;
    const { adviceStopText } = await import("../readings/mirrors/advice.ts");
    const advisory = adviceStopText(ctx.root, ctx.session);
    return advisory === "" ? undefined : { advisory };
  },
};

/**
 * Full built-in lifecycle contributor pipeline executed by `runHook` when no
 * custom `options.contributors` list is supplied.
 */
function freezeContributor(c: HookContributor): HookContributor {
  Object.freeze(c.events);
  if (c.priority !== undefined) Object.freeze(c.priority);
  return Object.freeze(c);
}

export const DEFAULT_CONTRIBUTORS: readonly HookContributor[] = Object.freeze(
  [
    orientContributor,
    stopPrepContributor,
    changedStatusContributor,
    regulateCarryContributor,
    traceContributor,
    feedContributor,
    editChokepointsContributor,
    specAtEditContributor,
    lexiconCheckContributor,
    specStopContributor,
    practicePreContributor,
    carryOverContributor,
    boundariesContributor,
    mirrorAlarmContributor,
    workStopContributor,
    vocabularyContributor,
    gapsContributor,
    undeclaredContributor,
    practiceStopContributor,
    economyContributor,
    latencyContributor,
    mirrorsAdviceContributor,
  ].map(freezeContributor),
);

/**
 * Create a hook runner that executes ONLY the supplied `contributors` in order.
 * Delegates through `runHook` so root confinement, work metering, hook voice,
 * commit-after-write, Stop deduplication/carry-over, and SubagentStop refusal
 * remain enforced in one chokepoint.
 */
export function createHookRunner(contributors: readonly HookContributor[]): HookRunner {
  const list = [...contributors];
  return (event, input, root, options = {}) => runHook(event, input, root, { ...options, contributors: list });
}

/** An edit's chokepoint check as data: how many invariants it checked, which failed (with their first bypass), and how many it could not check. */
export interface EditVerdict {
  checked: number;
  failed: { invariant: string; bypass?: string }[];
  unchecked: number;
  /** Why the instrument could not check at all, when it could not. */
  reason?: string;
}

/**
 * At a session's stop, start one reading of the tree it leaves when the
 * recorded one no longer describes it, so the next session starts on a fresh
 * one (df-84db9e4f). Detached and never waited on: the stop returns at once.
 * Only the session's own stop: a subagent stops while its session still
 * edits, and each stop would supersede the last one's reading.
 */
export async function refreshAtStop(root: string, options: HookOptions): Promise<void> {
  if (options.refresh === undefined || !mayHaveGaps(root)) return;
  try {
    const { currentGaps, structureFingerprint } = await import("../readings/scope/gaps.ts");
    const model = loadedSpecModel(root);
    const fingerprint = structureFingerprint(root, model);
    if (currentGaps(root, fingerprint, model) === undefined) await options.refresh(root, fingerprint);
  } catch {
    // A refresh that cannot start only means the next session reads the last reading, labeled.
  }
}

async function snapshotAtStop(root: string, session: string, patch: readonly string[], fingerprint: string, options: HookOptions): Promise<void> {
  if (patch.length === 0) {
    await snapshotTrace(root, session, { changed: patch });
    return;
  }
  if (options.snapshot !== undefined) {
    options.snapshot(root, session, fingerprint);
    return;
  }
  const model = loadedSpecModel(root);
  if (options.adapter === undefined) {
    await snapshotSession(root, session, options.door, model, patch);
    return;
  }
  await snapshotTrace(root, session, { adapter: options.adapter, changed: patch, model });
}

/**
 * Regulate's economy line: the files the prediction names besides the ones
 * the session wrote (who relies on them, what they rely on), and which of
 * those the session never read; advisory, nothing when there are none.
 */
export function economyStopText(snapshot: Snapshot | undefined, currentFingerprint?: string): string {
  if (snapshot === undefined || snapshot.changed.length === 0) return "";
  const changed = new Set(snapshot.changed);
  const others = snapshot.predicted.filter((f) => !changed.has(f));
  if (others.length === 0) return "";
  const read = new Set(snapshot.read);
  const unread = others.filter((f) => !read.has(f));
  const files = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
  const label = currentFingerprint === undefined || snapshot.fingerprint === currentFingerprint ? "Economy" : "Economy (as of an earlier patch)";
  const head = `${label}: this session wrote ${files(changed.size, "file")}; the prediction names ${files(others.length, "other file")} that rely on them or that they rely on, and the session read ${others.length - unread.length} of them.`;
  if (unread.length === 0) return head;
  return `${head} Not read: ${unread.slice(0, 6).join(", ")}${unread.length > 6 ? `, and ${unread.length - 6} more` : ""}.`;
}

/**
 * The warm-up the command line starts: this checkout's warm verb, detached
 * and never waited on; returns whether it started one. COHERENCE_NO_WARM_UP=1
 * starts nothing: the test suite sets it, since a detached server started in a
 * fixture outlives the test and writes into a folder the test is removing.
 */
export const WARM_UP = (root: string, language?: string): boolean => {
  if (process.env["COHERENCE_NO_WARM_UP"] === "1") return false;
  try {
    const child = spawn(process.execPath, cliArgs(OWN_CLI, "warm", ...(language === undefined ? [] : ["--language", language])), { cwd: root, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return child.pid !== undefined;
  } catch {
    // A warm-up that cannot start says so: the edit then checks nothing and puts nothing off, since the stop starts no server either.
    return false;
  }
};


/** The refresh the command line starts: this checkout's query structure, warm-only so a refresh never starts a language server, which records the reading it takes. */
// Settles once the refresh's mark is written, so the start that awaits it can say one is under way.
export const STRUCTURE_REFRESH = (root: string, fingerprint: string): Promise<unknown> =>
  Promise.all([import("../enforcement/server.ts"), import("../structure/refresh.ts")]).then(
    ([{ recordedServers }, { refreshInBackground, structureRefreshSlot }]) =>
      refreshInBackground(root, [process.execPath, OWN_CLI, "query", "structure", "--warm-only"], fingerprint, Date.now, structureRefreshSlot(root, () => recordedServers(root))),
    () => false,
  );

/**
 * The snapshot the command line starts at a stop: this checkout's economy
 * --snapshot, one per session, a newer patch superseding an older one, and
 * the same patch again only once a server is recorded after a snapshot that
 * found none. COHERENCE_NO_WARM_UP=1 starts nothing here either.
 */
export const ECONOMY_SNAPSHOT = (root: string, session: string, fingerprint: string): void => {
  if (process.env["COHERENCE_NO_WARM_UP"] === "1") return;
  void snapshotInBackground(root, session, fingerprint, [process.execPath, ...cliArgs(OWN_CLI, "economy", "--snapshot", session)]).catch(() => false);
};

/** The mirror refresh the command line starts: this checkout's query mirrors --refresh, which reads only when the kept reading is of another commit. */
export const MIRROR_REFRESH = (root: string): void => {
  refreshMirrorsInBackground(root, [process.execPath, ...cliArgs(OWN_CLI, "query", "mirrors", "--refresh")]);
};

/** Regulate's gap lines: the gaps this session touched, advisory, or nothing. */
export async function gapStopText(root: string, input: HookInput, changed: readonly string[]): Promise<string> {
  if (changed.length === 0 || !mayHaveGaps(root)) return "";
  try {
    const { currentGaps, declaredThisSession, regulateGapText, sessionGaps } = await import("../readings/scope/gaps.ts");
    const { loadSpec } = await import("../readings/scope/build.ts");
    const session = sessionOf(input);
    const model = loadedSpecModel(root);
    const now = currentGaps(root, undefined, model);
    const start = session === undefined ? undefined : sessionGaps(root, session);
    const spec = loadSpec(root, model);
    const declared = declaredThisSession(root, changed, spec);
    return regulateGapText({ changed, now, start, declared, spec, cli: await cliName(root) });
  } catch {
    return "";
  }
}

/** Regulate's coverage line: the first-ranked undeclared entrance in the files this session changed, advisory, or nothing. */
export async function undeclaredStopText(root: string, changed: readonly string[]): Promise<string> {
  if (changed.length === 0) return "";
  const { rankNow, regulateUndeclaredText, undeclaredNow } = await import("../structure/index.ts");
  return regulateUndeclaredText(changed, undeclaredNow(root), await cliName(root), (candidates, detected) => rankNow(root, candidates, detected));
}

/** Where a project keeps its hook voice: `<Event>.override.md` and `<Event>.append.md` under the root. */
export const HOOK_VOICE_DIR = join(".coherence", "hooks");

/** What a project declared for one event. */
export interface HookVoice {
  /** The text in place of what the event would say; "" is a deliberate silence. Absent when none is declared. */
  override?: string;
  /** The text that follows what the event says, or follows the override. */
  append?: string;
  /** A declared file that was not read, and why: outside the root, or unreadable. */
  problems: string[];
}

/** One declared file, trimmed, read where it really is and only when that is inside the root; undefined when absent. */
function voiceFile(root: string, event: HookEvent, kind: "override" | "append", problems: string[]): string | undefined {
  const name = join(HOOK_VOICE_DIR, `${event}.${kind}.md`);
  const path = join(root, name);
  if (!existsSync(path)) return undefined;
  try {
    // A link, of the file or of a folder above it, is followed only to see where it leads; a file outside the project is not read.
    const real = realpathSync(path);
    if (!within(root, real)) {
      problems.push(`${name} leads outside the project root; not read`);
      return undefined;
    }
    return readFileSync(real, "utf8").trim();
  } catch (error) {
    // A torn file costs the project its text for this event, never the session.
    problems.push(`${name} not read: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** The project's hook voice for one event: two stat calls when nothing is declared. */
export function readHookVoice(root: string, event: HookEvent): HookVoice {
  const problems: string[] = [];
  const override = voiceFile(root, event, "override", problems);
  const append = voiceFile(root, event, "append", problems);
  return { ...(override === undefined ? {} : { override }), ...(append === undefined ? {} : { append }), problems };
}

/** The values a voice file may name as {{session}}, {{agent}} and {{cli}}. */
export interface VoiceTokens {
  session?: string | undefined;
  agent?: string | undefined;
  cli?: string | undefined;
}

/**
 * The override in place of the canonical text, or the canonical text, then
 * the append, then a line for each declared file that was not read. Only the
 * three tokens are substituted, and only when a value was supplied: an
 * unsupplied one stays literal so the reader sees it was never filled.
 */
export function composeVoice(canonical: string, voice: HookVoice, tokens: VoiceTokens): string {
  const fill = (text: string): string => text.replace(/\{\{(session|agent|cli)\}\}/g, (whole, key: keyof VoiceTokens) => tokens[key] ?? whole);
  const base = voice.override === undefined ? canonical : fill(voice.override);
  const append = voice.append === undefined ? "" : fill(voice.append);
  const problems = voice.problems.map((p) => `Hook voice: ${p}`).join("\n");
  return [base, append, problems].filter((part) => part !== "").join("\n\n");
}

/** The canonical text with the project's voice over it; the canonical text alone, unchanged, when nothing is declared. */
async function voiced(root: string, input: HookInput, canonical: string, voice: HookVoice): Promise<string> {
  if (voice.override === undefined && voice.append === undefined && voice.problems.length === 0) return canonical;
  return composeVoice(canonical, voice, { session: sessionOf(input), agent: agentOf(input), cli: await cliName(root) });
}

/** Where a session's orient in a nested project is marked delivered: transient, as the feed cursors and practice firings are. */
function orientedPath(root: string, session: string): string {
  return join(root, ".coherence", "orient", fileStemOf(session));
}

/** Whether this session has had orient in this project. */
function oriented(root: string, session: string): boolean {
  return existsSync(orientedPath(root, session));
}

/** Of the projects given, the one this session was last oriented in, as a project reached from above; undefined when it entered none. */
function lastEntered(projects: readonly string[], session: string | undefined): HookProject | undefined {
  if (session === undefined) return undefined;
  let found: { root: string; at: number } | undefined;
  for (const root of projects) {
    try {
      const at = statSync(orientedPath(root, session)).mtimeMs;
      if (found === undefined || at > found.at) found = { root, at };
    } catch {
      // not entered
    }
  }
  return found === undefined ? undefined : { kind: "project", root: found.root, above: true };
}

function markOriented(root: string, session: string): void {
  try {
    mkdirSync(dirname(orientedPath(root, session)), { recursive: true });
    writeFileSync(orientedPath(root, session), new Date().toISOString() + "\n");
  } catch {
    // Without the marker the next tool use orients again; nothing is lost but words.
  }
}


/**
 * The project an event belongs to, for a hook installed at `base`: a tool
 * event that writes named files belongs where its files are; every other
 * event, a shell command among them, where its cwd is (hookProject).
 */
function eventProject(event: HookEvent, input: HookInput, base: string, cwd: string): HookProject {
  const subjects = (event === "PreToolUse" || event === "PostToolUse") && namesWrittenFiles(input.tool_name) ? writtenPaths(input, base) : [];
  return hookProject(base, subjects, cwd);
}

function isParsersNotStarted(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "COHERENCE_PARSERS_NOT_STARTED";
}

/** Run a synchronous callee that only needs parsers on fallback paths, starting parsers lazily on demand without restating the callee's condition. */
async function withLazyParsers<T>(fn: () => T): Promise<T> {
  try {
    return fn();
  } catch (error) {
    if (!isParsersNotStarted(error)) throw error;
    await startParsers();
    return fn();
  }
}

/**
 * Keep the index of watched files for the declared mirrors, from the spec
 * model this event already read: a start and a stop, so a mirror declared or
 * a closure grown by a change no hook saw is watched from then on.
 */
async function keepMirrorsFromModel(root: string): Promise<void> {
  const model = specModelOrNull(root);
  if ("error" in model) return;
  const { keepMirrorIndex } = await import("./mirrors.ts");
  try {
    keepMirrorIndex(root, model.components.flatMap((c) => c.mirrors ?? []));
  } catch {
    // An index that cannot be built is built again at the next edit that needs one, which says so if it cannot.
  }
}

/** Run one event. `input` is the parsed stdin the host sent; `root` defaults to its cwd. */
export async function runHook(event: HookEvent, input: HookInput, fallbackRoot: string, options: HookOptions = {}): Promise<HookResult> {
  // One isolated spec-model cache per event via AsyncLocalStorage so overlapping calls never clobber each other;
  // the body stays inside runHook, the chokepoint for its exit codes.
  return eventModelsStore.run(new Map(), async () => {
  // The work this call does is counted in its own scope (work-meter.ts), which a test reads once the call returns.
  const work = openWork();
  const began = options.startedAt ?? Date.now();
  const installed = installedRoot(fallbackRoot);
  const given = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : fallbackRoot;
  // The project is the folder holding the nearest coherence.config.json (or .coherence) to what the event is about; the rest of the repository is outside it.
  const routed = installed !== undefined && !within(installed, given) ? undefined : eventProject(event, input, installed ?? given, given);
  // Above several projects, an event belongs to the one this session last entered: a stop at the repository root regulates the project the session worked in.
  const place = routed?.kind === "several" ? lastEntered(routed.projects, sessionOf(input)) ?? routed : routed;
  try {
    if (place !== undefined && place.kind !== "project") return quiet(place);
    // A session at the repository root has not entered the project below until a tool use inside it delivers orient: until then it hears one line at its start and nothing else.
    if (place?.kind === "project" && place.above === true) {
      const session = sessionOf(input);
      if (session === undefined || !oriented(place.root, session)) return pointer(place.root);
    }
    return timed(await answer());
  } finally {
    closeWork(work);
  }

  /** A session start above a project it has not entered names the project in one line; every other event says nothing. Nothing is read or written. */
  function pointer(root: string): HookResult {
    if (!START_EVENTS.has(event)) return { stdout: "", stderr: "", exit: 0 };
    const context = `Coherence is adopted in ${relative(given, root) || "."} below this folder; its orient arrives with the first edit or command inside it, and work elsewhere hears nothing from it.`;
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) + "\n", stderr: "", exit: 0 };
  }

  /** An event outside every project is ignored: nothing read, nothing written, nothing said; a session start above several says so in one line. */
  function quiet(where: Exclude<HookProject, { kind: "project" }>): HookResult {
    if (where.kind === "several" && START_EVENTS.has(event)) {
      const context = `Coherence: this folder holds ${where.projects.length} projects (${where.projects.map((p) => relative(given, p) || ".").join(", ")}); its hooks answer for one at a time, so they say nothing here. Start the session in one of them, or edit a file inside one.`;
      return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) + "\n", stderr: "", exit: 0 };
    }
    return { stdout: "", stderr: "", exit: 0 };
  }

  /** Keep the call's time, and let a tool hook over the latency budget say so in its own answer. */
  function timed(result: HookResult): HookResult {
    if (result.exit === OUTSIDE_ROOT_EXIT) return result;
    const ms = Date.now() - began;
    const root = place?.kind === "project" ? place.root : installed ?? given;
    const session = sessionOf(input);
    if (session !== undefined) recordHookTime(root, session, { at: new Date().toISOString(), event, ms });
    // Last, once the answer is made: a detached flush started earlier would compete with the hook's own work.
    if (event === "SessionStart" || event === "Stop") options.telemetry?.(root, event, input);
    if (event === "SessionStart") options.updateCheck?.(root, event);
    if (event === "SessionStart" || event === "Stop") options.mirrors?.(root);
    const answered = overBudget(result, ms, root);
    // What reached the host is kept for a person to read (hook-said.ts), once the answer is whole; silence keeps nothing.
    if (session !== undefined && answered.exit === 0) {
      const said = saidIn(answered.stdout);
      if (said !== undefined) keepSaid(root, event, { at: new Date().toISOString(), session, ...said, ...(TOOL_HOOKS.has(event) ? toolOf(root, input as Record<string, unknown>) : {}) });
    }
    return answered;
  }

  /** A tool hook over the latency budget says so in its own answer. */
  function overBudget(result: HookResult, ms: number, root: string): HookResult {
    if (!TOOL_HOOKS.has(event) || result.exit !== 0) return result;
    const line = overBudgetLine(event, ms, latencyBudget(root));
    if (line === "") return result;
    try {
      const answered = (result.stdout.trim() === "" ? {} : JSON.parse(result.stdout)) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
      const context = answered.hookSpecificOutput?.additionalContext;
      const next = { ...answered, hookSpecificOutput: { ...answered.hookSpecificOutput, hookEventName: event, additionalContext: context === undefined || context === "" ? line : `${context}\n${line}` } };
      return { ...result, stdout: JSON.stringify(next) + "\n" };
    } catch {
      return result;
    }
  }

  /**
   * A project nested below the folder holding the host's settings is
   * oriented lazily: the first tool use inside it this session carries the
   * orient a session start would have, once; its commit keeps the baseline,
   * the gaps and the marker, as a start's does.
   */
  async function answer(): Promise<HookResult> {
    const result = await respond();
    const activeContributors = options.contributors ?? DEFAULT_CONTRIBUTORS;
    if (!activeContributors.some((c) => c.id === "orient")) return result;
    if (place?.kind !== "project" || within(place.root, installed ?? given) || !TOOL_HOOKS.has(event) || result.exit !== 0) return result;
    const session = sessionOf(input);
    if (session === undefined || oriented(place.root, session)) return result;
    const root = place.root;
    await startParsers();
    const vocabulary = await startVocabulary(root);
    const reading = vocabulary.reading;
    const gaps = await gapReading(root);
    const start = await startReading(root, input, reading, gaps);
    const { saveSessionGaps } = await import("../readings/scope/gaps.ts");
    const text = start.text;
    const answered = (result.stdout.trim() === "" ? {} : JSON.parse(result.stdout)) as { hookSpecificOutput?: { additionalContext?: string } };
    const before = answered.hookSpecificOutput?.additionalContext;
    const context = before === undefined || before === "" ? text : `${text}\n${before}`;
    const stdout = JSON.stringify({ ...answered, hookSpecificOutput: { ...answered.hookSpecificOutput, hookEventName: event, additionalContext: context } }) + "\n";
    const commit = (): void => {
      result.commit?.();
      keepStateFiles(root);
      openFeed(root, session);
      vocabulary.keepBaseline(session);
      keepPlaced(root, session, start.journal);
      const found = gaps.now ?? gaps.last;
      if (found !== undefined) saveSessionGaps(root, session, found);
      markOriented(root, session);
    };
    return { ...result, stdout, commit };
  }

  /** Execute a HookContributor pipeline inside runHook so REFUSE_EXIT, OUTSIDE_ROOT_EXIT, voice, Stop memory, and work metering stay chokepointed in one place. */
  async function runContributors(contributors: readonly HookContributor[], root: string, host: string, voice: HookVoice): Promise<HookResult> {
    const session = sessionOf(input);
    const files =
      event === "PreToolUse"
        ? writtenFiles(root, input, host)
        : event === "PostToolUse"
          ? keepProjectFilesOf(root, writtenFiles(root, input, host))
          : [];
    const contributorIds = new Set(contributors.map((c) => c.id));
    let cachedTexts: readonly ContributorWrite[] | undefined;
    let changedTask: Promise<ChangedFiles> | undefined;
    let cachedWalls: readonly Unable[] | undefined;
    let cachedCli: Promise<string> | undefined;
    let changedFailureReported = false;
    const baseCtx = {
      event,
      root,
      host,
      given,
      session,
      input,
      options,
      startedAt: began,
      extraProjects: routed?.kind === "several" ? routed.projects : [],
      writtenFiles: files,
      get writtenTexts(): readonly ContributorWrite[] {
        if (cachedTexts === undefined) {
          cachedTexts = TOOL_HOOKS.has(event)
            ? writtenTexts(input).flatMap(({ name, text }) => {
                const absolute = resolve(host, name);
                if (!within(root, absolute)) return [];
                const file = relative(realSpelling(root), realSpelling(absolute)).split(sep).join("/");
                return [{ file, text }];
              })
            : [];
        }
        return cachedTexts;
      },
      changed: () => (changedTask ??= changedFiles(root)),
      walls: () => (cachedWalls ??= unableWalls(root, input)),
      cli: () => (cachedCli ??= cliName(root)),
      model: () => specModelOrNull(root),
      invalidateModel: () => {
        eventModelsStore.getStore()?.delete(root);
      },
      hasContributor: (id: string) => contributorIds.has(id),
      reportChangedFailure: (failure: string, note: string) => {
        if (changedFailureReported) return undefined;
        changedFailureReported = true;
        return `Changed files: not known (${failure}); ${note}`;
      },
    };

    // Stable sort matching contributors by per-event priority (default 0 preserves array order).
    const ordered = contributors
      .filter((c) => c.events.includes(event))
      .map((c, index) => ({ c, index, p: c.priority?.[event] ?? 0 }))
      .sort((a, b) => a.p - b.p || a.index - b.index)
      .map((entry) => entry.c);

    const parts: string[] = [];
    let hasRefuse = false;
    let blockStop = false;
    const commits: (() => void)[] = [];
    const alwaysCommits: (() => void)[] = [];
    const deadlineMs = options.deadlineMs ?? DEFAULT_HOOK_DEADLINE_MS;
    const deadlineAt = deadlineMs > 0 ? Date.now() + deadlineMs : undefined;
    const perCapMs = options.contributorTimeoutMs;

    for (const contributor of ordered) {
      const controller = new AbortController();
      const ctx: ContributorContext = Object.create(baseCtx, {
        signal: { value: controller.signal, enumerable: true },
      });
      const remainingDeadline = deadlineAt === undefined ? undefined : deadlineAt - Date.now();
      const effectiveTimeoutMs =
        remainingDeadline !== undefined && perCapMs !== undefined && perCapMs > 0
          ? Math.min(remainingDeadline, perCapMs)
          : remainingDeadline !== undefined
            ? remainingDeadline
            : perCapMs !== undefined && perCapMs > 0
              ? perCapMs
              : undefined;

      const contribStart = Date.now();
      let res;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (effectiveTimeoutMs !== undefined && effectiveTimeoutMs <= 0) {
          const err = new Error(`hook deadline exceeded (${deadlineMs}ms)`);
          controller.abort(err);
          throw err;
        }
        if (effectiveTimeoutMs !== undefined) {
          const timeoutRace = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(`timed out after ${effectiveTimeoutMs}ms`);
              controller.abort(err);
              reject(err);
            }, effectiveTimeoutMs);
          });
          const task = Promise.resolve().then(() => contributor.run(ctx));
          res = await Promise.race([task, timeoutRace]);
        } else {
          res = await contributor.run(ctx);
        }
        // Catch synchronous (or tight-loop) contributors that overrun the deadline before the event loop can fire setTimeout.
        const now = Date.now();
        if (deadlineAt !== undefined && now > deadlineAt) {
          const err = new Error(`hook deadline exceeded (${deadlineMs}ms)`);
          controller.abort(err);
          throw err;
        }
        if (perCapMs !== undefined && perCapMs > 0 && now - contribStart > perCapMs) {
          const err = new Error(`timed out after ${perCapMs}ms`);
          controller.abort(err);
          throw err;
        }
      } catch (error) {
        if (isParsersNotStarted(error)) throw error;
        // Isolate a failing or timing-out contributor so other contributors still run.
        // Only enforcing contributors fail closed at SubagentStop; advisory contributors (gaps, economy, latency, advice, etc.) stay advisory and never refuse a stop.
        const message = `Hook contributor "${contributor.id}" failed: ${error instanceof Error ? error.message : String(error)}`;
        parts.push(message);
        if (event === "SubagentStop" && contributor.enforces === true) hasRefuse = true;
        continue;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (res === undefined) continue;
      if (res.refuse !== undefined && res.refuse !== "") {
        parts.push(res.refuse);
        hasRefuse = true;
      }
      if (res.advisory !== undefined && res.advisory !== "") parts.push(res.advisory);
      if (res.context !== undefined && res.context !== "") parts.push(res.context);
      if (res.blockStop === true) blockStop = true;
      if (res.commit !== undefined) {
        if (res.commitAlways === true) alwaysCommits.push(res.commit);
        else commits.push(res.commit);
      }
    }
    if (session !== undefined && START_EVENTS.has(event) && !within(root, host)) {
      alwaysCommits.push(() => markOriented(root, session));
    }

    const compose = (...fns: readonly ((() => void) | undefined)[]): (() => void) | undefined => {
      const active = fns.filter((fn): fn is () => void => fn !== undefined);
      return active.length > 0 ? (): void => { for (const fn of active) fn(); } : undefined;
    };
    const allCommits = compose(...alwaysCommits, ...commits);
    const activeCommits = voice.override === undefined ? allCommits : compose(...alwaysCommits);
    const alwaysOnly = compose(...alwaysCommits);
    const stopMessageResult = async (body: string, commitFn?: () => void): Promise<HookResult> => {
      const message = await voiced(root, input, body === "" ? "" : `Regulate (${event}):\n${body}`, voice);
      if (message === "") return { stdout: "", stderr: "", exit: 0, ...(commitFn !== undefined ? { commit: commitFn } : {}) };
      return { stdout: JSON.stringify({ systemMessage: message }) + "\n", stderr: "", exit: 0, ...(commitFn !== undefined ? { commit: commitFn } : {}) };
    };

    if (event === "SubagentStop") {
      if (hasRefuse && input.stop_hook_active !== true) {
        // The refusal is enforcement: no override reaches its reason, and an append only follows it.
        const { override: _unheard, ...heard } = voice;
        const reason = await voiced(root, input, `Regulate found what this session owes; settle it before stopping.\n${parts.join("\n")}`, heard);
        return { stdout: "", stderr: reason, exit: REFUSE_EXIT, ...(allCommits !== undefined ? { commit: allCommits } : {}) };
      }
      // The stop goes through: what this subagent recorded waits for its coordinator's next boundary.
      const parent = typeof input.session_id === "string" && input.session_id !== "" ? input.session_id : undefined;
      if (session !== undefined && parent !== undefined && !isMainThread(input)) leaveReturn(root, parent, session, agentOf(input));
      return stopMessageResult(parts.join("\n"), activeCommits);
    }

    if (event === "Stop") {
      if (session === undefined) return stopMessageResult(parts.join("\n"), activeCommits);
      // The host shows a stop's systemMessage to the user alone: each line is said once, what the session owes blocks once so
      // the agent reads it, and the rest is carried into the next prompt, which the agent does read.
      const fresh = unsaid(root, session, parts);
      if (fresh.parts.length === 0) return { stdout: "", stderr: "", exit: 0, ...(activeCommits !== undefined ? { commit: activeCommits } : {}) };
      const freshText = fresh.parts.join("\n");
      const owes = blockStop || fresh.lines.some((line) => /^Practice \S.* has no enactment since/.test(line));
      if (owes && input.stop_hook_active !== true) {
        const reason = await voiced(root, input, `Regulate (Stop): before stopping, record what this session owes.\n${freshText}`, voice);
        if (reason !== "") {
          return {
            stdout: JSON.stringify({ decision: "block", reason }) + "\n",
            stderr: "",
            exit: 0,
            commit: () => {
              rememberSaid(root, session, fresh.lines, undefined);
              activeCommits?.();
            },
          };
        }
      }
      const message = await voiced(root, input, `Regulate (Stop):\n${freshText}`, voice);
      if (message === "") return { stdout: "", stderr: "", exit: 0 };
      return {
        stdout: JSON.stringify({ systemMessage: message }) + "\n",
        stderr: "",
        exit: 0,
        commit: () => {
          rememberSaid(root, session, fresh.lines, message);
          activeCommits?.();
        },
      };
    }

    const context = await voiced(root, input, parts.join("\n"), voice);
    if (context === "") return { stdout: "", stderr: "", exit: 0, ...(alwaysOnly !== undefined ? { commit: alwaysOnly } : {}) };
    return {
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) + "\n",
      stderr: "",
      exit: 0,
      ...(activeCommits !== undefined ? { commit: activeCommits } : {}),
    };
  }

  async function respond(): Promise<HookResult> {
    // The cwd arrives on stdin from the harness; a tree that is not the one this hook was installed for is none of its business.
    if (place === undefined) {
      return { stdout: "", stderr: `hook ${event}: the working directory "${given}" is not inside the project root this hook was installed for (${installed}); nothing was read and nothing was written\n`, exit: OUTSIDE_ROOT_EXIT };
    }
    const root = place.kind === "project" ? place.root : given;
    // A tool names a relative path from where the host runs: the folder holding its settings, which is the root unless the project is nested below it.
    const host = installed ?? given;
    const voice = readHookVoice(root, event);
    const deadlineMs = options.deadlineMs ?? DEFAULT_HOOK_DEADLINE_MS;
    const deadlineAt = deadlineMs > 0 ? began + deadlineMs : undefined;
    const activeContributors = await resolveActiveContributors(root, event, sessionOf(input), options.contributors, deadlineAt, options.contributorTimeoutMs);
    return runContributors(activeContributors, root, host, voice);
  }
  });
}

const PLUGIN_WARN_DIR = join(".coherence", "cache", "plugin-warned");

function pluginWarnPath(root: string, session: string): string {
  return join(root, PLUGIN_WARN_DIR, `${fileStemOf(session)}.json`);
}

function loadPluginWarned(root: string, session: string): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(pluginWarnPath(root, session), "utf8")) as unknown;
    return Array.isArray(raw) ? new Set(raw.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

/**
 * Resolve the active HookContributor list for `root`: when `explicit` is given,
 * run it as-is; otherwise register project plugins and append any configured
 * `contributes: { hooks: true }` plugin contributors.
 *
 * Strictly additive and namespaced (`plugin:<pluginName>:<id>`): a hook plugin
 * can NEVER replace, remove, or shadow a built-in contributor (enforcing or
 * otherwise), and receives a frozen copy of `DEFAULT_CONTRIBUTORS`. Plugin
 * module loads and factory calls run inside the same hook deadline via
 * `invokePlugin`, and failures surface visibly (deduplicated once per session
 * on tool hooks so a broken plugin does not spam every tool call).
 */
async function resolveActiveContributors(
  root: string,
  event: HookEvent,
  session: string | undefined,
  explicit?: readonly HookContributor[],
  deadlineAt?: number,
  perCapMs?: number,
): Promise<readonly HookContributor[]> {
  if (explicit !== undefined) return explicit;
  try {
    readEnforcementConfig(root);
  } catch {
    return DEFAULT_CONTRIBUTORS;
  }
  const plugins = hookContributorPlugins(root);
  if (plugins.length === 0) return DEFAULT_CONTRIBUTORS;
  const builtInIds = new Set(DEFAULT_CONTRIBUTORS.map((c) => c.id));
  const frozenDefaults = Object.freeze([...DEFAULT_CONTRIBUTORS]) as unknown as readonly import("../core/pure.ts").PluginHookContributor[];
  const merged: HookContributor[] = [...DEFAULT_CONTRIBUTORS];
  const failureNotes: string[] = [];
  for (const plugin of plugins) {
    const remaining = deadlineAt === undefined ? undefined : deadlineAt - Date.now();
    const timeoutMs =
      remaining !== undefined && perCapMs !== undefined && perCapMs > 0
        ? Math.min(remaining, perCapMs)
        : remaining !== undefined
          ? remaining
          : perCapMs !== undefined && perCapMs > 0
            ? perCapMs
            : DEFAULT_HOOK_DEADLINE_MS;
    const result = await invokePlugin(
      plugin,
      (mod) => {
        if (typeof mod.hooks !== "function") throw new Error(`module exports no hooks factory`);
        const supplied = mod.hooks({ root, defaults: frozenDefaults });
        if (!Array.isArray(supplied)) throw new Error(`hooks() must return an array of HookContributors`);
        return supplied;
      },
      { timeoutMs },
    );
    if (!result.ok) {
      failureNotes.push(`Hook plugin "${result.plugin}" failed: ${result.reason}`);
      continue;
    }
    for (const item of result.value) {
      if (item === null || typeof item !== "object" || typeof item.id !== "string" || item.id === "" || !Array.isArray(item.events) || typeof item.run !== "function") {
        failureNotes.push(`Hook plugin "${plugin.name}" returned an invalid contributor (requires non-empty id, events, run)`);
        continue;
      }
      if (builtInIds.has(item.id)) {
        failureNotes.push(`Hook plugin "${plugin.name}" tried to claim built-in contributor id "${item.id}" — contributes.hooks is strictly additive and cannot replace built-in contributors`);
        continue;
      }
      const badEvents = (item.events as readonly unknown[]).filter((e) => typeof e !== "string" || !isHookEvent(e));
      if (badEvents.length > 0) {
        failureNotes.push(`Hook plugin "${plugin.name}" contributor "${item.id}" names unknown hook event(s): ${badEvents.join(", ")}`);
        continue;
      }
      const contrib: HookContributor = {
        ...(item as unknown as HookContributor),
        id: `plugin:${plugin.name}:${item.id}`,
      };
      merged.push(contrib);
    }
  }
  if (failureNotes.length > 0) {
    if (TOOL_HOOKS.has(event) && session !== undefined) {
      const prior = loadPluginWarned(root, session);
      const fresh = failureNotes.filter((note) => !prior.has(note));
      if (fresh.length > 0) {
        merged.push({
          id: "plugin-hook-failures",
          events: [event],
          run: () => ({
            advisory: fresh.join("\n"),
            commit: () => {
              try {
                const next = new Set(prior);
                for (const note of fresh) next.add(note);
                mkdirSync(join(root, PLUGIN_WARN_DIR), { recursive: true });
                writeAtomically(pluginWarnPath(root, session), JSON.stringify([...next].sort()));
              } catch {
                // Transient cache write failure never blocks a tool hook.
              }
            },
          }),
        });
      }
    } else {
      merged.push({
        id: "plugin-hook-failures",
        events: [event],
        run: () => ({ advisory: failureNotes.join("\n") }),
      });
    }
  }
  return merged;
}

/** Read and parse the event JSON the host writes to stdin; an empty or malformed stdin is an empty event. */
export async function readStdinJson(stream: NodeJS.ReadableStream): Promise<HookInput> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as HookInput) : {};
  } catch {
    return {};
  }
}
