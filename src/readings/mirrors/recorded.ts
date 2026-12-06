/**
 * The mirror reading as the hooks see it: never computed in a hook. A reading
 * takes about a second on Coherence and grows with the project and its
 * history, and a hook has a 3 s latency budget, so a hook only reads the last
 * reading kept here, under .coherence/mirrors (transient, like the Structure
 * reading's record), and starts a new one detached, never waiting on it.
 *
 * What is kept is what orient needs: the commit the reading read, when, the
 * groups the threshold policy surfaces, and the alarms. query mirrors keeps
 * it whenever it reads HEAD with the default options; the session start and
 * the stop start `query mirrors --refresh` in the background, which reads
 * only when the kept reading is of another commit than HEAD.
 *
 * Node-only, and it never imports the reading (mirrors.ts) or the compiler:
 * a hook that loads this module loads neither.
 */

import { CONFIG_FILE, execFileSync, spawn, writeAtomically } from "../../core/index.ts";
import { rulesDigest } from "./rules-digest.ts";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { EffectMotif, Finding, Group, MigrationArrow, MirrorReading, Restatement, StackedMigration } from "./model.ts";
import { alarmsOf, alarmText, parsedLanguagesText, restatementCounts, surfaced, unfinishedCallerCount, unreadText, type RestatementCounts } from "./policy.ts";

/** Where the kept reading and the refresh mark live: transient, never committed. */
export const MIRRORS_DIR = join(".coherence", "mirrors");

/** 2: the reading counts the code files it read and the files it left unread for their language. */
const RECORD_VERSION = 2;

/** Maximum surfaced groups persisted in reading.json so orient stays fast on huge monorepos while keeping exact surfacedCount. */
export const RECORDED_SURFACED_CAP = 50;

export interface RecordedMirrors {
  version: number;
  /** The commit the reading read. */
  commit: string;
  /** When it was kept (ISO). */
  at: string;
  ms: number;
  sets: number;
  /** The code files the reading parsed. */
  read: number;
  /** The tracked files in a language it does not parse, by extension. */
  unread: Record<string, number>;
  /** How many groups the reading had in all. */
  groups: number;
  /** The groups the threshold policy puts in front of the agent, in rank order (bounded at RECORDED_SURFACED_CAP). */
  surfaced: Group[];
  /** Exact total surfaced groups before capping, present when surfaced was truncated; absent on older records (use surfaced.length). */
  surfacedCount?: number;
  /** Every finding of the alarm-worthy shape, wherever it ranked. */
  alarms: Finding[];
}

function readingPath(root: string): string {
  return join(root, MIRRORS_DIR, "reading.json");
}

/** 2: bounded mirror reading kept for Scope beside orient's reading.json, with authoritative drifted count and deduplicated rawMotifFiles. */
const SCOPE_VERSION = 2;
const SCOPE_RESTATEMENTS_CAP = 200;
const SCOPE_APART_CAP = 100;
const SCOPE_MOTIFS_CAP = 100;

/**
 * The full mirror reading projected into a bounded file for Scope (`.coherence/mirrors/scope.json`),
 * separate from `reading.json` so hooks never parse restatement/motif arrays while Scope gets the
 * full counts, top restatements, migration arrows, side-effect motifs, and closure alarms.
 */
export interface ScopeMirrorsReading {
  version: number;
  commit: string;
  at: string;
  ms: number;
  rules: string;
  read: number;
  unread: Record<string, number>;
  counts: RestatementCounts & { unnamed: number; drifted: number };
  restatements: Restatement[];
  omittedRestatements?: number;
  testNamed: Restatement[];
  omittedTestNamed?: number;
  excluded: Restatement[];
  omittedExcluded?: number;
  declared: Restatement[];
  omittedDeclared?: number;
  unnamed?: Restatement[];
  omittedUnnamed?: number;
  migrations: MigrationArrow[];
  stackedMigrations?: StackedMigration[];
  migrationsNote?: string;
  motifs: EffectMotif[];
  omittedMotifs?: number;
  /** Unique non-wrapper files across all motifs (before capping), so a file in multiple motifs is never counted twice. */
  rawMotifFiles: number;
  alarms: Finding[];
}

function scopePath(root: string): string {
  return join(root, MIRRORS_DIR, "scope.json");
}

function cap<T>(items: readonly T[], limit: number): { kept: T[]; omitted: number } {
  return items.length <= limit ? { kept: [...items], omitted: 0 } : { kept: items.slice(0, limit), omitted: items.length - limit };
}

/** Keep a reading for orient (`reading.json`) and a bounded projection for Scope (`scope.json`). */
export function recordMirrors(root: string, reading: MirrorReading, now: () => Date = () => new Date()): RecordedMirrors {
  const at = now().toISOString();
  const alarms = alarmsOf(reading.groups);
  const allSurfaced = reading.groups.filter(surfaced);
  const keptSurfaced = cap(allSurfaced, RECORDED_SURFACED_CAP);
  const recorded: RecordedMirrors = {
    version: RECORD_VERSION,
    commit: reading.commit,
    at,
    ms: reading.ms,
    sets: reading.sets,
    read: reading.read,
    unread: reading.unread,
    groups: reading.groups.length,
    surfaced: keptSurfaced.kept,
    ...(keptSurfaced.omitted > 0 ? { surfacedCount: allSurfaced.length } : {}),
    alarms,
  };
  writeAtomically(readingPath(root), JSON.stringify(recorded));

  const rest = cap(reading.restatements, SCOPE_RESTATEMENTS_CAP);
  const testNamed = cap(reading.testNamed, SCOPE_APART_CAP);
  const excluded = cap(reading.excluded, SCOPE_APART_CAP);
  const declared = cap(reading.declared, SCOPE_APART_CAP);
  const unnamed = cap(reading.unnamed ?? [], SCOPE_APART_CAP);
  const allMotifs = reading.motifs ?? [];
  const motifs = cap(allMotifs, SCOPE_MOTIFS_CAP);
  const drifted = reading.restatements.filter((r) => r.kind === "drift" || (r.kind === "subset" && r.odd !== undefined)).length;
  const rawMotifFileSet = new Set<string>();
  for (const m of allMotifs) {
    const wrapperFiles = new Set(m.wrappers.map((w) => w.file));
    for (const s of m.sites) if (!wrapperFiles.has(s.file)) rawMotifFileSet.add(s.file);
  }
  const scope: ScopeMirrorsReading = {
    version: SCOPE_VERSION,
    commit: reading.commit,
    at,
    ms: reading.ms,
    rules: reading.rules,
    read: reading.read,
    unread: reading.unread,
    counts: { ...restatementCounts(reading), unnamed: reading.unnamed?.length ?? 0, drifted },
    restatements: rest.kept,
    ...(rest.omitted > 0 ? { omittedRestatements: rest.omitted } : {}),
    testNamed: testNamed.kept,
    ...(testNamed.omitted > 0 ? { omittedTestNamed: testNamed.omitted } : {}),
    excluded: excluded.kept,
    ...(excluded.omitted > 0 ? { omittedExcluded: excluded.omitted } : {}),
    declared: declared.kept,
    ...(declared.omitted > 0 ? { omittedDeclared: declared.omitted } : {}),
    ...(unnamed.kept.length > 0 ? { unnamed: unnamed.kept } : {}),
    ...(unnamed.omitted > 0 ? { omittedUnnamed: unnamed.omitted } : {}),
    migrations: [...(reading.migrations ?? [])],
    ...(reading.stackedMigrations === undefined || reading.stackedMigrations.length === 0 ? {} : { stackedMigrations: [...reading.stackedMigrations] }),
    ...(reading.migrationsNote === undefined ? {} : { migrationsNote: reading.migrationsNote }),
    motifs: motifs.kept,
    ...(motifs.omitted > 0 ? { omittedMotifs: motifs.omitted } : {}),
    rawMotifFiles: rawMotifFileSet.size,
    alarms,
  };
  writeAtomically(scopePath(root), JSON.stringify(scope));
  return recorded;
}

/** The last Scope mirror reading kept, or undefined when none was or it cannot be read. */
export function lastMirrorsScope(root: string): ScopeMirrorsReading | undefined {
  try {
    const parsed = JSON.parse(readFileSync(scopePath(root), "utf8")) as ScopeMirrorsReading;
    return parsed.version === SCOPE_VERSION &&
      typeof parsed.commit === "string" &&
      Array.isArray(parsed.restatements) &&
      Array.isArray(parsed.migrations) &&
      Array.isArray(parsed.motifs)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Where each reading's restatement counts are kept, by commit, with the rules that counted them. */
const COUNTS_FILE = "counts.json";
/** How many commits' counts are kept: enough for a branch's base, never a history. */
const COUNTS_KEPT = 200;

export interface KeptCounts {
  rules: string;
  at: string;
  counts: RestatementCounts;
}

/** Keep a reading's counts under its commit and its rules, so a later reading under other rules can say what the rules changed. */
export function recordCounts(root: string, commit: string, kept: KeptCounts): void {
  const path = join(root, MIRRORS_DIR, COUNTS_FILE);
  let all: Record<string, KeptCounts[]> = {};
  try {
    all = JSON.parse(readFileSync(path, "utf8")) as Record<string, KeptCounts[]>;
  } catch {
    all = {};
  }
  const here = (all[commit] ?? []).filter((k) => k.rules !== kept.rules);
  all[commit] = [...here, kept];
  const commits = Object.keys(all);
  for (const c of commits.slice(0, Math.max(0, commits.length - COUNTS_KEPT))) delete all[c];
  writeAtomically(path, JSON.stringify(all));
}

/** The counts kept for a commit under rules other than these, the latest first. */
export function earlierCounts(root: string, commit: string, rules: string): KeptCounts | undefined {
  try {
    const all = JSON.parse(readFileSync(join(root, MIRRORS_DIR, COUNTS_FILE), "utf8")) as Record<string, KeptCounts[]>;
    return (all[commit] ?? []).filter((k) => k.rules !== rules).sort((x, y) => y.at.localeCompare(x.at))[0];
  } catch {
    return undefined;
  }
}

/** The last reading kept, or undefined when none was or it cannot be read. */
export function lastMirrors(root: string): RecordedMirrors | undefined {
  try {
    const parsed = JSON.parse(readFileSync(readingPath(root), "utf8")) as RecordedMirrors;
    return parsed.version === RECORD_VERSION && typeof parsed.commit === "string" && Array.isArray(parsed.surfaced) && Array.isArray(parsed.alarms) && typeof parsed.read === "number" && typeof parsed.unread === "object" && parsed.unread !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------ background refresh */

interface RefreshMark {
  pid: number;
  at: string;
}

/** How long a refresh may run before another may start in its place. */
const REFRESH_STALE_MS = 10 * 60 * 1000;

function refreshPath(root: string): string {
  return join(root, MIRRORS_DIR, "refresh.json");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function headCommit(root: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

interface StopState {
  head: string;
  rules: string;
}

function stopStateOf(root: string): StopState | undefined {
  const head = headCommit(root);
  return head === undefined ? undefined : { head, rules: rulesDigest(root) };
}

function isDueAt(root: string, state: StopState): boolean {
  const scope = lastMirrorsScope(root);
  return !(lastMirrors(root)?.commit === state.head && scope?.commit === state.head && scope.rules === state.rules);
}

export function mirrorsDue(root: string): boolean {
  const state = stopStateOf(root);
  return state !== undefined && isDueAt(root, state);
}

const ATTEMPT_RETRY_MS = 10 * 60 * 1000;

function attemptPath(root: string): string {
  return join(root, MIRRORS_DIR, "attempt.json");
}

function configText(root: string): string {
  try {
    return readFileSync(join(root, CONFIG_FILE), "utf8");
  } catch {
    return "";
  }
}

function attemptKey(root: string, state: StopState): string {
  return createHash("sha256").update(`${state.head}\0${state.rules}\0${configText(root)}`).digest("hex");
}

function isWorthStartingAt(root: string, state: StopState, key: string, now: () => number): boolean {
  if (!isDueAt(root, state)) return false;
  try {
    const attempt = JSON.parse(readFileSync(attemptPath(root), "utf8")) as { key?: unknown; at?: unknown };
    const age = now() - Date.parse(String(attempt.at));
    return !(attempt.key === key && age >= 0 && age < ATTEMPT_RETRY_MS);
  } catch {
    return true;
  }
}

export function mirrorsWorthStarting(root: string, now: () => number = Date.now): boolean {
  const state = stopStateOf(root);
  return state !== undefined && isWorthStartingAt(root, state, attemptKey(root, state), now);
}

export function startMirrorRefresh(root: string, command: readonly string[], now: () => number = Date.now): boolean {
  const state = stopStateOf(root);
  if (state === undefined) return false;
  const key = attemptKey(root, state);
  if (!isWorthStartingAt(root, state, key, now)) return false;
  try {
    writeAtomically(attemptPath(root), JSON.stringify({ key, at: new Date(now()).toISOString() }));
  } catch {
    return false;
  }
  if (refreshMirrorsInBackground(root, command, now)) return true;
  forgetMirrorAttempt(root);
  return false;
}

export function forgetMirrorAttempt(root: string): void {
  rmSync(attemptPath(root), { force: true });
}

/** The refresh under way, when one is alive and young enough to still count. */
export function mirrorRefreshUnderWay(root: string, now: () => number = Date.now): RefreshMark | undefined {
  try {
    const mark = JSON.parse(readFileSync(refreshPath(root), "utf8")) as RefreshMark;
    return alive(mark.pid) && now() - Date.parse(mark.at) < REFRESH_STALE_MS ? mark : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start one reading in the background: detached, its output discarded, never
 * waited on, and not while another is alive. `command` is the argv that
 * refreshes (the CLI's query mirrors --refresh), which reads only when the
 * kept reading is of another commit. Returns whether one started.
 */
export function refreshMirrorsInBackground(root: string, command: readonly string[], now: () => number = Date.now): boolean {
  try {
    if (mirrorRefreshUnderWay(root, now) !== undefined) return false;
    const [program, ...args] = command;
    if (program === undefined) return false;
    const child = spawn(program, args, { cwd: root, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    if (child.pid === undefined) return false;
    writeAtomically(refreshPath(root), JSON.stringify({ pid: child.pid, at: new Date(now()).toISOString() } satisfies RefreshMark));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------- orient */

/** How long one orient line may be, so the start injection's budget does not grow with the project. */
export const ORIENT_LINE_LIMIT = 320;
/** How many alarms orient names before it counts the rest. */
const ORIENT_ALARMS = 2;

/**
 * Whether the kept reading left the project's code unread: it parsed no code
 * file while some were in another language, or the files it left unread
 * outnumber the ones it parsed. A TypeScript project with a few stray Python
 * fixtures is read, and orient says nothing of them (query mirrors still does).
 */
export function codeUnread(recorded: RecordedMirrors): boolean {
  const unread = Object.values(recorded.unread).reduce((sum, n) => sum + n, 0);
  return unread > 0 && unread > recorded.read;
}

function cut(line: string): string {
  return line.length <= ORIENT_LINE_LIMIT ? line : `${line.slice(0, ORIENT_LINE_LIMIT - 1)}…`;
}

/**
 * Orient's hand-list lines, from the kept reading alone: one line counting
 * the surfaced groups and naming the strongest, and one per alarm (at most
 * two, the rest counted), and one when it left the project's code unread.
 * Nothing when no reading was kept or it surfaces nothing. Advisory, labeled with the commit and time it read.
 */
export function orientMirrorText(recorded: RecordedMirrors | undefined, cli: string, scope?: ScopeMirrorsReading): string {
  if (recorded === undefined) return "";
  const lines: string[] = [];
  const asOf = `the mirror reading at ${recorded.commit.slice(0, 7)}, ${recorded.at.slice(0, 16).replace("T", " ")} UTC`;
  if (codeUnread(recorded)) lines.push(cut(`Hand lists (${asOf}; advisory): not read for ${unreadText(recorded.unread)}; the reading parses ${parsedLanguagesText()}.`));
  const top = recorded.surfaced[0]?.findings[0];
  if (top !== undefined) {
    const n = recorded.surfacedCount ?? recorded.surfaced.length;
    lines.push(cut(`Hand lists (${asOf}; advisory, never blocking): ${n} group${n === 1 ? "" : "s"} of lists kept by hand that mirror each other across files; the strongest, ${top.a.name} (${top.a.file}:${top.a.line}), is ${top.verdict} against ${top.b.name} (${top.b.file}${top.b.line > 0 ? `:${top.b.line}` : ""}). ${cli} query mirrors lists them.`));
  }
  for (const f of recorded.alarms.slice(0, ORIENT_ALARMS)) lines.push(cut(`Hand list drifted (${asOf}): ${alarmText(f)}.`));
  if (recorded.alarms.length > ORIENT_ALARMS) lines.push(`and ${recorded.alarms.length - ORIENT_ALARMS} more drifted lists of files: ${cli} query mirrors`);
  if (scope !== undefined) {
    const parts: string[] = [];
    if (scope.counts.unheld > 0) {
      const { drifted } = scope.counts;
      parts.push(`${scope.counts.unheld} unheld restatement${scope.counts.unheld === 1 ? "" : "s"}${drifted > 0 ? ` (${drifted} drifted)` : ""}`);
    }
    const totalMotifs = scope.motifs.length + (scope.omittedMotifs ?? 0);
    if (totalMotifs > 0) {
      const topMotif = scope.motifs[0];
      const topNote = topMotif === undefined ? "" : ` (top: ${topMotif.primitives.map((p) => p.split("::").pop() ?? p).join(" + ")} in ${topMotif.files} files)`;
      parts.push(`${totalMotifs} motif${totalMotifs === 1 ? "" : "s"}${topNote}`);
    }
    if (scope.migrations.length > 0) {
      const unfinished = scope.migrations.filter((a) => a.liveSource && (a.remaining ?? 0) > 0);
      const remaining = unfinishedCallerCount(unfinished);
      const stacked = scope.stackedMigrations?.length ?? 0;
      const detail =
        unfinished.length === 0
          ? ""
          : ` (${unfinished.length} unfinished, ${remaining} caller${remaining === 1 ? "" : "s"} left${stacked === 0 ? "" : `, ${stacked} stacked`})`;
      parts.push(`${scope.migrations.length} migration arrow${scope.migrations.length === 1 ? "" : "s"}${detail}`);
    }
    if (parts.length > 0) {
      lines.push(cut(`Mirrors (${asOf}; advisory, never blocking): ${parts.join(", ")}. ${cli} query mirrors lists them.`));
    }
  }
  return lines.join("\n");
}

/** Orient's block: the lines above from the last kept reading, followed by a blank line, or nothing. */
export function mirrorBlock(root: string, cli: string): string {
  const text = orientMirrorText(lastMirrors(root), cli, lastMirrorsScope(root));
  return text === "" ? "" : `${text}\n\n`;
}
