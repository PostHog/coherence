/**
 * What the mirror reading puts in front of the agent, and what it proposes
 * (d-9f7c91c8). Pure functions over a reading; no file, no git, no parser,
 * so orient can use them on the recorded reading inside a hook's budget.
 *
 *   Never a spec problem, never blocking: everything here is advisory.
 *   Surfaced: a group that is cross-file, shares 3 or more names in one
 *     finding, and scores 20 or more. Everything else is listed on request.
 *   The alarm: a list of files drifted from the import closure of its own
 *     files, with the commit that grew the closure alone named. That shape is
 *     precise (BROWSER_SOURCES and b37627e), so it is named wherever it ranks.
 *   Proposed declarations: latent and duplicate findings of surfaced groups,
 *     and every alarm, as a pair the edit-time alarm can watch.
 */

import { DERIVED, DERIVED_EXCLUSION_KEYS, EXCLUSION_KEYS, type EffectMotif, type ExclusionKey, type Finding, type Group, type MigrationArrow, type MirrorReading, type Restatement, type SetRef, type StackedMigration, type Verdict } from "./model.ts";
import { languageTitlesWithSlot } from "../../plugins/languages.ts";

/** The question's usage line, in query's usage and in its own errors. */
export const MIRRORS_USAGE = "  query mirrors [--all] [--limit <n>] [--rev <rev>] [--no-history] [--json | --proposals | --restatements | --paradigms] [--base <rev>]   lists kept by hand that mirror another list, a folder or an import closure (hand lists), read from git objects at a revision; advisory: by default only cross-file groups sharing 3 or more names and scoring 20 or more; --proposals: the pairs proposed for declaration; --restatements: each value written in two or more files that nothing holds equal, ranked, with the one source each would come from; --paradigms: git-mined migration arrows and repeated side-effect boundary motifs; --base <rev>: what the code changed since that revision, apart from what the rules changed";

/** The threshold policy's numbers: a group shares at least this many names in one finding, and scores at least this much. */
export const SURFACE_SHARED = 3;
export const SURFACE_SCORE = 20;

function setsOf(group: Group): SetRef[] {
  return group.findings.flatMap((f) => [f.a, f.b, ...f.copies]);
}

/** Whether the group's sets live in more than one file: a copy beside its source is in the editor's sight. */
export function crossFile(group: Group): boolean {
  return new Set(setsOf(group).map((s) => s.file)).size > 1;
}

/** Whether the group is put in front of the agent: cross-file, three or more names shared in one finding, score 20 or more. */
export function surfaced(group: Group): boolean {
  return crossFile(group) && group.findings.some((f) => f.shared.length >= SURFACE_SHARED) && group.score >= SURFACE_SCORE;
}

/** The alarm-worthy shape: a list of files drifted from the import closure of its own files, with a missed commit named. */
export function isAlarm(finding: Finding): boolean {
  return finding.verdict === "drifted"
    && finding.b.form === "closure"
    && finding.b.list === `${finding.a.file}:${finding.a.line}`
    && (finding.history?.missed.length ?? 0) > 0;
}

export function alarmsOf(groups: readonly Group[]): Finding[] {
  return groups.flatMap((g) => g.findings.filter(isAlarm));
}

/**
 * A declaration proposed for the edit-time alarm, which owns the declaration
 * format; this is only the reading's proposal. `universe` is one recipe:
 *
 *   "closure of files"            the import closure of the list's own files
 *   "keys of <file>:<name>"       the keys of the object literal declared there
 *   "literal at <file>:<line>"    the other literal collection at that line
 */
export interface ProposedPair {
  list: { file: string; line: number; name: string };
  universe: string;
  /** The list's members as the reading saw them. */
  members: string[];
  /** The universe's members as the reading saw them. */
  mirrors: string[];
  verdict: Verdict;
  /** The group's rank in the reading, and the finding's score. */
  rank: number;
  score: number;
  /** For an alarm: the commits that grew one side alone. */
  missed?: string[];
  /** A third literal that accounts for the difference: the list together with it is the universe (KINDS with WORK_KINDS is RECORD_ROLES). */
  together?: { file: string; line: number; name: string };
}

/** The declaration name of a set: an object's keys or values are read off the object's name. */
function declared(s: SetRef): string {
  return s.name.replace(/ (keys|values)$/, "");
}

/** The universe recipe for a finding's other side, or undefined when it is none of the three (a folder, a module's exports, an index's closure). */
export function recipeOf(finding: Finding): string | undefined {
  const { a, b } = finding;
  if (b.form === "closure") return b.list === `${a.file}:${a.line}` ? "closure of files" : undefined;
  if (DERIVED.has(b.form)) return undefined;
  if (b.form === "keys") return `keys of ${b.file}:${declared(b)}`;
  return `literal at ${b.file}:${b.line}`;
}

/** The pairs the reading proposes to declare: latent and duplicate findings of surfaced groups, and every alarm. */
export function proposalsOf(groups: readonly Group[]): ProposedPair[] {
  const out: ProposedPair[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const f of group.findings) {
      const wanted = isAlarm(f) || (surfaced(group) && (f.verdict === "latent" || f.verdict === "duplicate"));
      if (!wanted || DERIVED.has(f.a.form)) continue;
      const universe = recipeOf(f);
      if (universe === undefined) continue;
      const key = `${f.a.file}:${f.a.line}:${f.a.name}|${universe}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const missed = f.history?.missed.map((m) => `${m.commit} added ${m.member} to the ${m.side === "a" ? "list" : "universe"} alone (${m.subject})`);
      out.push({
        list: { file: f.a.file, line: f.a.line, name: declared(f.a) },
        universe,
        members: f.a.members,
        mirrors: f.b.members,
        verdict: f.verdict,
        rank: group.rank,
        score: f.score,
        ...(isAlarm(f) && missed !== undefined ? { missed } : {}),
        ...(f.union === undefined ? {} : { together: { file: f.union.file, line: f.union.line, name: declared(f.union) } }),
      });
    }
  }
  return out;
}

/* ---------------------------------------------------------------- text */

/** What the reading parses, said wherever it names what it did not read. */
export function parsedLanguagesText(): string {
  const titles = languageTitlesWithSlot("mirrors");
  if (titles.length === 0) return "Markdown";
  return `${titles.join(", ")} and Markdown`;
}

/** The files left unread for their language, most first: "4123 .py files, 3 .rs files"; "" when none were. */
export function unreadText(unread: Readonly<Record<string, number>>): string {
  return Object.entries(unread).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([ext, n]) => `${n} ${ext} file${n === 1 ? "" : "s"}`).join(", ");
}

export function where(s: SetRef): string {
  return `${s.file}${s.line > 0 ? `:${s.line}` : ""} ${s.name} [${s.form}${s.checked ? ", checked" : ""}]`;
}

/** One alarm in one sentence: the list, what it lacks, and the commit that grew the closure alone. */
export function alarmText(f: Finding): string {
  const lacks = f.onlyB.slice(0, 4).join(", ") + (f.onlyB.length > 4 ? ` and ${f.onlyB.length - 4} more` : "");
  const extra = f.onlyA.length === 0 ? "" : `; it names ${f.onlyA.slice(0, 3).join(", ")} the closure does not reach`;
  const missed = (f.history?.missed ?? []).filter((m) => m.side === "b").slice(0, 2).map((m) => `${m.commit} added ${m.member} to the closure alone`);
  const named = missed.length > 0 ? missed.join("; ") : (f.history?.missed ?? []).slice(0, 1).map((m) => `${m.commit} added ${m.member} to the list alone`).join("");
  return `${declared(f.a)} (${f.a.file}:${f.a.line}) has drifted from the import closure of its own files${lacks === "" ? "" : `: it lacks ${lacks}`}${extra}; ${named}`;
}

export function findingLines(f: Finding): string[] {
  const lines = [`  ${f.verdict.toUpperCase()}  score ${f.score.toFixed(1)}  shared ${f.shared.length}, J ${f.jaccard.toFixed(2)}`, `     ${where(f.a)}`, `     ${where(f.b)}`];
  for (const c of f.copies) lines.push(`     copy: ${where(c)}`);
  if (f.union !== undefined) lines.push(`     = together with ${where(f.union)}`);
  if (f.onlyA.length > 0) lines.push(`     only in the first: ${f.onlyA.join(", ")}`);
  if (f.onlyB.length > 0) lines.push(`     only in the second: ${f.onlyB.join(", ")}`);
  const h = f.history;
  if (h !== undefined && h.together.length + h.lagged.length + h.missed.length > 0) {
    lines.push(`     history: kept together in ${h.together.length} commit(s); ${h.lagged.length} shared name(s) caught up later`);
    for (const m of h.missed.slice(0, 3)) lines.push(`     missed: ${m.commit} added ${m.member} to the ${m.side === "a" ? "first" : "second"} alone (${m.subject})`);
  }
  return lines;
}

/** The answer to query mirrors: alarms, then the groups asked for (surfaced ones by default), each with its findings. */
export function readingText(reading: MirrorReading, options: { all?: boolean; limit?: number } = {}): string {
  const shown = options.all === true ? reading.groups : reading.groups.filter(surfaced);
  const limited = options.limit === undefined ? shown : shown.slice(0, options.limit);
  const surfacedCount = reading.groups.filter(surfaced).length;
  const unread = unreadText(reading.unread);
  const lines = [
    `mirror reading at ${reading.commit.slice(0, 7)} (${reading.rev}): ${reading.sets} sets, ${reading.groups.length} groups, ${surfacedCount} worth a look (cross-file, ${SURFACE_SHARED} or more shared names, score ${SURFACE_SCORE} or more), in ${reading.ms} ms${unread === "" ? "" : `; not read: ${unread} (the reading parses ${parsedLanguagesText()})`}`,
    "Advisory: hand lists are never a spec problem and never block. --all lists every group.",
    restatementCountText(reading),
    paradigmCountText(reading),
  ];
  const alarms = alarmsOf(reading.groups);
  if (alarms.length > 0) {
    lines.push("", "Drifted from its own import closure, with the commit named:");
    for (const f of alarms) lines.push(`  ${alarmText(f)}`);
  }
  for (const g of limited) {
    lines.push("", `#${g.rank}  score ${g.score.toFixed(1)}  ${g.findings.length} finding(s)${surfaced(g) ? "" : "  (on request)"}`);
    for (const f of g.findings.slice(0, options.all === true ? Infinity : 3)) lines.push(...findingLines(f));
    if (options.all !== true && g.findings.length > 3) lines.push(`  … and ${g.findings.length - 3} more in this group`);
  }
  if (limited.length < shown.length) lines.push("", `and ${shown.length - limited.length} more groups`);
  return lines.join("\n");
}

/* -------------------------------------------------------- restatements */

/** The excluded restatements counted by key, and by entry within it: what the config lowered the count by. */
export function exclusionCounts(excluded: readonly Restatement[]): { key: ExclusionKey; count: number; entries: { entry: string; count: number }[] }[] {
  return [...EXCLUSION_KEYS, ...DERIVED_EXCLUSION_KEYS].map((key) => {
    const mine = excluded.filter((r) => r.by?.key === key);
    const entries = [...new Set(mine.map((r) => r.by!.entry))].map((entry) => ({ entry, count: mine.filter((r) => r.by!.entry === entry).length }));
    return { key, count: mine.length, entries };
  }).filter((k) => k.count > 0);
}

type Counted = Pick<MirrorReading, "restatements" | "held" | "excluded" | "testNamed" | "declared">;

export interface RestatementCounts {
  unheld: number;
  held: number;
  /** Named by a test reading every copy: counted apart from held and unheld so mentioning a copy never reads as a fix. */
  testNamed: number;
  excluded: number;
  excludedBy: ReturnType<typeof exclusionCounts>;
  /** Declared different on purpose by a comment at the copy. */
  declared: number;
}

/**
 * The counts, apart: unheld (the count that only falls), excluded by the
 * config's restatements key (by key, and by entry within it), held (by import,
 * type, or declared mirror), named by a test (counted apart from held), and
 * declared different on purpose. A count that falls because the config grew
 * reads as a rise in excluded, never as a fix.
 */
export function restatementCounts(reading: Counted): RestatementCounts {
  const excluded = reading.excluded ?? [];
  return { unheld: reading.restatements.length, held: reading.held, testNamed: (reading.testNamed ?? []).length, excluded: excluded.length, excludedBy: exclusionCounts(excluded), declared: (reading.declared ?? []).length };
}

/** The counts as one phrase: "33 unheld, 6 excluded by config (data: 4, scripts: 2), 9 excluded as derived (generated: 9), 4 held, 2 named by a test, 1 declared different". */
export function restatementCountsPhrase(reading: Counted): string {
  const c = restatementCounts(reading);
  const config = c.excludedBy.filter((k) => (EXCLUSION_KEYS as readonly string[]).includes(k.key));
  const derived = c.excludedBy.filter((k) => !(EXCLUSION_KEYS as readonly string[]).includes(k.key));
  const sum = (ks: typeof config): number => ks.reduce((n, k) => n + k.count, 0);
  const list = (ks: typeof config): string => (ks.length === 0 ? "" : ` (${ks.map((k) => `${k.key}: ${k.count}`).join(", ")})`);
  return `${c.unheld} unheld, ${sum(config)} excluded by config${list(config)}, ${sum(derived)} excluded as derived${list(derived)}, ${c.held} held, ${c.testNamed} named by a test, ${c.declared} declared different`;
}

/** The count line: every count apart, and what each means. */
export function restatementCountText(reading: Counted): string {
  return `Restatements: ${restatementCountsPhrase(reading)} (one value written in two or more files; unheld is the count to lower, by a fix; excluded by config is what the config's restatements key names, and excluded as derived what the reading itself finds generated, a migration, an example app, or another party's (owned); held is what an import, a type or a declared mirror holds; named by a test is read by a test naming every copy, counted apart from held; declared different is a comment at the copy). --restatements lists them.`;
}

/** A base and a head read under the same rules, and the base's count under earlier rules when one was kept: what the code changed, apart from what the rules changed. */
export interface BaseComparison {
  base: { commit: string; counts: RestatementCounts };
  head: { commit: string; counts: RestatementCounts };
  rules: string;
  /** The base's count as an earlier reading kept it, under other rules. */
  earlier?: { rules: string; counts: RestatementCounts };
  /** Restatements at the head that the base, under these rules, does not have: born since the base. */
  born: Restatement[];
  /** Restatements unheld at the base that the head counts as excluded by config or declared different: reclassified, never removed. */
  reclassified: Restatement[];
}

const keyOf = (r: Restatement): string =>
  r.members !== undefined && r.members.length > 0
    ? `${r.kind}|${[...r.members].sort().join("\u0000")}`
    : `${r.kind}|${r.value}`;

export function compareWithBase(base: MirrorReading, head: MirrorReading, earlier?: { rules: string; counts: RestatementCounts }): BaseComparison {
  const before = new Set(base.restatements.map(keyOf));
  // Anything moved out of unheld without removing the copy (config exclusion, declaration, test mention, or dropping a constant's name) is reclassified, never fixed (d-fc099227).
  const apart = new Map([...(head.excluded ?? []), ...(head.declared ?? []), ...(head.testNamed ?? []), ...(head.unnamed ?? [])].map((r) => [keyOf(r), r]));
  return {
    reclassified: base.restatements.flatMap((r) => apart.get(keyOf(r)) ?? []),
    base: { commit: base.commit, counts: restatementCounts(base) },
    head: { commit: head.commit, counts: restatementCounts(head) },
    rules: head.rules,
    ...(earlier === undefined || earlier.rules === head.rules ? {} : { earlier }),
    born: head.restatements.filter((r) => !before.has(keyOf(r))),
  };
}

/** The comparison as lines: what the code removed or added, what the rules changed, what config excluded, and each restatement born since the base. */
export function baseComparisonText(c: BaseComparison): string {
  // What config, a declaration, a test mention, or dropping a name moved out of unheld is no fix: it is said apart, and the code is credited with the rest.
  const code = c.base.counts.unheld - c.head.counts.unheld - c.reclassified.length;
  const lines = [
    `Since ${c.base.commit.slice(0, 7)}, both read under rules ${c.rules}: unheld ${c.base.counts.unheld} → ${c.head.counts.unheld}; the code ${code >= 0 ? `removed ${code}` : `added ${-code}`}; reclassified ${c.reclassified.length} (excluded by config, named by a test, unnamed, or declared different, not fixed); excluded by config ${c.base.counts.excluded} → ${c.head.counts.excluded}; held ${c.base.counts.held} → ${c.head.counts.held}.`,
  ];
  if (c.earlier !== undefined) {
    const rules = c.earlier.counts.unheld - c.base.counts.unheld;
    lines.push(`The rules changed the base's count by ${rules >= 0 ? `-${rules}` : `+${-rules}`}: rules ${c.earlier.rules} read it as ${c.earlier.counts.unheld} unheld, rules ${c.rules} as ${c.base.counts.unheld}. That change is the detector's, not the code's.`);
  }
  if (c.born.length > 0) {
    lines.push(`Born since the base (${c.born.length}):`);
    c.born.forEach((r, i) => lines.push(...restatementLines(r, i + 1)));
  }
  return lines.join("\n");
}

const quoted = (value: string): string => (value.length > 80 ? `${JSON.stringify(value.slice(0, 79))}…` : JSON.stringify(value));

/** One restatement: what is restated and where, what drifted, and where it would live once. */
export function restatementLines(r: Restatement, index: number): string[] {
  const what = r.members === undefined ? `the value ${quoted(r.value)}` : `${r.members.length} members: ${r.members.slice(0, 8).join(", ")}${r.members.length > 8 ? ", …" : ""}`;
  const lines = [`${index}. ${r.kind}  ${what}${r.by === undefined ? "" : `  (excluded by ${r.by.key} ${r.by.entry})`}`];
  for (const s of r.sites) lines.push(`     ${s.file}${s.line > 0 ? `:${s.line}` : ""}${s.name === undefined ? "" : ` ${s.name}`}`);
  if (r.odd !== undefined) lines.push(`     ${r.odd.lacks} lacks ${r.odd.member}`);
  for (const f of r.forms ?? []) lines.push(`     also as ${f.kind}: ${quoted(f.value)} at ${f.sites.map((s) => `${s.file}:${s.line}`).join(", ")}`);
  lines.push(`     source: ${r.source}`);
  return lines;
}

/** The answer to query mirrors --restatements: the counts, then each restatement in rank order, then the ones counted apart. */
export function restatementsText(reading: MirrorReading, options: { limit?: number } = {}): string {
  const shown = options.limit === undefined ? reading.restatements : reading.restatements.slice(0, options.limit);
  const lines = [
    `restatements at ${reading.commit.slice(0, 7)} (${reading.rev}), rules ${reading.rules}: ${restatementCountText(reading).replace(/^Restatements: /, "").replace(/ --restatements lists them\.$/, "")}`,
    "Ranked: what has already diverged, then what history shows changed apart, then what changed together, then what never changed; copies across parts of the project first within each. Advisory: never a spec problem and never blocking.",
  ];
  shown.forEach((r, i) => lines.push("", ...restatementLines(r, i + 1)));
  if (shown.length < reading.restatements.length) lines.push("", `and ${reading.restatements.length - shown.length} more`);
  const apart = (title: string, list: readonly Restatement[]): void => {
    if (list.length === 0) return;
    lines.push("", title);
    list.forEach((r, i) => lines.push("", ...restatementLines(r, i + 1)));
  };
  const excluded = reading.excluded ?? [];
  const by = restatementCounts(reading).excludedBy.flatMap((k) => k.entries.map((e) => `${k.key} ${e.entry}: ${e.count}`)).join("; ");
  apart(`Excluded by the config's restatements key, counted apart and never in unheld (${by}):`, excluded);
  apart("Named by a test reading every copy (counted apart from held):", reading.testNamed ?? []);
  apart("Declared different on purpose by a comment at the copy:", reading.declared ?? []);
  return lines.join("\n");
}

/* ----------------------------------------------------------- paradigms */

export function unfinishedCallerCount(arrows: readonly MigrationArrow[]): number {
  const byFrom = new Map<string, number>();
  for (const a of arrows) {
    if (!a.liveSource || (a.remaining ?? 0) <= 0) continue;
    const key = `${a.language}\u0000${a.from}`;
    byFrom.set(key, Math.max(byFrom.get(key) ?? 0, a.remaining!));
  }
  let total = 0;
  for (const n of byFrom.values()) total += n;
  return total;
}

export function paradigmCountText(reading: Pick<MirrorReading, "migrations" | "stackedMigrations" | "migrationsNote" | "motifs">): string {
  const arrows = reading.migrations ?? [];
  const live = arrows.filter((a) => a.liveSource);
  const unfinished = live.filter((a) => (a.remaining ?? 0) > 0);
  const remainingCallers = unfinishedCallerCount(unfinished);
  const stacked = reading.stackedMigrations ?? [];
  const motifs = reading.motifs ?? [];
  const rawSites = motifs.reduce((sum, m) => sum + m.rawFiles, 0);
  const note = reading.migrationsNote === undefined ? "" : ` [${reading.migrationsNote}]`;
  const progress =
    unfinished.length === 0
      ? ""
      : `, ${unfinished.length} unfinished (${remainingCallers} caller${remainingCallers === 1 ? "" : "s"} left${stacked.length === 0 ? "" : `, ${stacked.length} stacked`})`;
  return `Paradigms: ${live.length} live migration arrow${live.length === 1 ? "" : "s"} (${arrows.length} total${progress})${note}, ${motifs.length} side-effect motif${motifs.length === 1 ? "" : "s"} (${rawSites} raw file site${rawSites === 1 ? "" : "s"}). --paradigms lists them.`;
}

function migrationLines(a: MigrationArrow, index: number): string[] {
  const progress =
    a.remaining === undefined
      ? ""
      : a.remaining === 0
        ? " done"
        : ` ${a.remaining} left (${Math.round((a.files / (a.files + a.remaining)) * 100)}% done)`;
  const tag = `${a.files}f/${a.commits.length}c${progress}${a.sameSymbol ? " same-symbol" : ""}${a.liveSource ? "" : " source-gone"}${a.scope === "" ? "" : ` scope=${a.scope}`}`;
  const lines = [
    `${index}. ${a.from}  ==>  ${a.to}  [${tag}]`,
    `     commits: ${a.commits.slice(0, 4).join(", ")}${a.commits.length > 4 ? ` (+${a.commits.length - 4} more)` : ""} (dir ${(a.directionality * 100).toFixed(0)}%, netDelta ${a.netDelta >= 0 ? `+${a.netDelta}` : a.netDelta})`,
  ];
  if (a.remaining !== undefined && a.remaining > 0 && a.remainingFiles !== undefined && a.remainingFiles.length > 0) {
    const shown = a.remainingFiles.slice(0, 5);
    const more = a.remaining - shown.length;
    lines.push(`     remaining (${a.remaining}): ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`);
  }
  return lines;
}

function stackedMigrationLines(s: StackedMigration, index: number): string[] {
  const scopeNote = s.scope === "" ? "" : ` scope=${s.scope}`;
  if (s.kind === "chain") {
    const [a, b] = s.arrows;
    return [
      `${index}. [chain${scopeNote}] ${a!.from}  ==>  ${a!.to} (${a!.remaining} left)  ==>  ${b!.to} (${b!.remaining} left)`,
      `     finish retiring ${a!.from} before/alongside migrating ${a!.to} to avoid 3-way dual-model debt`,
    ];
  }
  const targets = s.arrows.map((a) => `${a.to} (${a.files}f)`).join(" vs ");
  return [
    `${index}. [fork${scopeNote}] ${s.pivot} (${s.arrows[0]!.remaining} left)  ==>  ${targets}`,
    `     two active replacements for ${s.pivot} in the same scope — converge on one target`,
  ];
}

function motifLines(m: EffectMotif, index: number): string[] {
  const lines = [
    `${index}. ${m.primitives.join(" + ")}  [${m.files} files, ${m.rawFiles} raw, score ${m.score.toFixed(1)}]`,
  ];
  if (m.wrappers.length > 0) {
    lines.push(`     existing wrappers: ${m.wrappers.map((w) => `${w.file}::${w.name} (${w.callers} callers)`).join(", ")}`);
  }
  const byFile = new Map<string, string[]>();
  for (const s of m.sites) byFile.set(s.file, [...(byFile.get(s.file) ?? []), `${s.fn}:${s.line}${s.exported ? "*" : ""}`]);
  const entries = [...byFile.entries()].map(([f, fns]) => `${f} (${fns.slice(0, 2).join(", ")})`);
  lines.push(`     sites: ${entries.slice(0, 6).join(", ")}${entries.length > 6 ? ` (+${entries.length - 6} more)` : ""}`);
  return lines;
}

/** The answer to query mirrors --paradigms: git-mined migration arrows and repeated side-effect motifs. */
export function paradigmsText(reading: MirrorReading, options: { limit?: number } = {}): string {
  const arrows = reading.migrations ?? [];
  // Surface unfinished migrations (remaining > 0) ahead of already-completed ones so `--limit` never hides open debt.
  const liveArrows = arrows
    .filter((a) => a.liveSource)
    .sort((a, b) => Number((b.remaining ?? 0) > 0) - Number((a.remaining ?? 0) > 0) || (b.remaining ?? 0) - (a.remaining ?? 0) || b.files - a.files || a.from.localeCompare(b.from));
  const stacked = reading.stackedMigrations ?? [];
  const motifs = reading.motifs ?? [];
  const shownArrows = options.limit === undefined ? liveArrows : liveArrows.slice(0, options.limit);
  const shownMotifs = options.limit === undefined ? motifs : motifs.slice(0, options.limit);
  const lines = [
    `paradigms at ${reading.commit.slice(0, 7)} (${reading.rev}), rules ${reading.rules}: ${paradigmCountText(reading).replace(/^Paradigms: /, "").replace(/ --paradigms lists them\.$/, "")}`,
    "Advisory: migration arrows guard PreToolUse against resurrecting migrated imports; side-effect motifs track repeated boundary implementations to consolidate.",
    ...(reading.migrationsNote === undefined ? [] : [`Note: ${reading.migrationsNote}`]),
    ...(stacked.length === 0
      ? []
      : ["", `Stacked active migrations (${stacked.length}):`, ...stacked.flatMap((s, i) => ["", ...stackedMigrationLines(s, i + 1)])]),
    "",
    `Live migration arrows (${liveArrows.length}):`,
  ];
  if (shownArrows.length === 0) lines.push("  none");
  else shownArrows.forEach((a, i) => lines.push("", ...migrationLines(a, i + 1)));
  if (shownArrows.length < liveArrows.length) lines.push("", `and ${liveArrows.length - shownArrows.length} more arrows`);
  lines.push("", `Bounded side-effect motifs (${motifs.length}):`);
  if (shownMotifs.length === 0) lines.push("  none");
  else shownMotifs.forEach((m, i) => lines.push("", ...motifLines(m, i + 1)));
  if (shownMotifs.length < motifs.length) lines.push("", `and ${motifs.length - shownMotifs.length} more motifs`);
  return lines.join("\n");
}
