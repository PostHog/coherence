/**
 * query mirrors: the mirror reading on request.
 *
 *   query mirrors [--all] [--limit <n>] [--rev <rev>] [--no-history] [--json | --proposals | --restatements | --paradigms] [--base <rev>] [--refresh]
 *
 * By default the groups the threshold policy surfaces, at HEAD; --all every
 * group; --json the whole reading with the alarms and the proposals;
 * --proposals only the proposed declarations, as JSON; --restatements the
 * values written in two or more files that nothing holds equal, ranked, each
 * with the one source it would come from (restatements.ts), then the ones the
 * config's restatements key excludes, each naming its entry; --paradigms the
 * git-mined migration arrows and repeated side-effect boundary motifs; the
 * default answer and --json say the counts apart: unheld, excluded by config
 * (by key and entry), held, and named by a test. A reading of HEAD with the
 * default options (history read, loose pairs left out) is kept for the hooks
 * (recorded.ts). --refresh is what a hook starts in the background: it reads
 * and keeps only when the kept reading is of another commit, and prints
 * nothing. --base reads that revision too, under the same rules, and says what
 * the code removed apart from what the rules changed (from the base's counts
 * kept under earlier rules) and each restatement born since.
 */

import { execFileSync } from "../../core/index.ts";
import type { Io } from "../../core/index.ts";
import { MirrorUnable, readMirrors, rulesDigest, type MirrorReading } from "./mirrors.ts";
import { keptDeclines, recordAdviceIndex, tuningAt, tuningProposals, tuningText } from "./advice.ts";
import { alarmsOf, baseComparisonText, compareWithBase, MIRRORS_USAGE, paradigmsText, proposalsOf, readingText, restatementCounts, restatementsText, surfaced } from "./policy.ts";
import { earlierCounts, lastMirrors, lastMirrorsScope, recordCounts, recordMirrors } from "./recorded.ts";

interface Parsed {
  all: boolean;
  json: boolean;
  proposals: boolean;
  restatements: boolean;
  paradigms: boolean;
  history: boolean;
  refresh: boolean;
  base: string | undefined;
  rev: string | undefined;
  limit: number | undefined;
}

function parse(argv: readonly string[]): Parsed | string {
  const parsed: Parsed = { all: false, json: false, proposals: false, restatements: false, paradigms: false, history: true, refresh: false, base: undefined, rev: undefined, limit: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--all") parsed.all = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--proposals") parsed.proposals = true;
    else if (arg === "--restatements") parsed.restatements = true;
    else if (arg === "--paradigms") parsed.paradigms = true;
    else if (arg === "--no-history") parsed.history = false;
    else if (arg === "--refresh") parsed.refresh = true;
    else if (arg === "--rev" || arg === "--limit" || arg === "--base") {
      const value = argv[++i];
      if (value === undefined || value === "") return `${arg} needs a value`;
      if (arg === "--rev") parsed.rev = value;
      else if (arg === "--base") parsed.base = value;
      else {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) return "--limit needs a whole number of 1 or more";
        parsed.limit = n;
      }
    } else return `unknown argument ${arg}`;
  }
  if ([parsed.json, parsed.proposals, parsed.restatements, parsed.paradigms].filter(Boolean).length > 1) return "--json, --proposals, --restatements and --paradigms are separate answers; ask for one";
  return parsed;
}

function headCommit(root: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

export async function mirrorsCommand(root: string, argv: readonly string[], io: Pick<Io, "out" | "err">, stdin?: NodeJS.ReadableStream): Promise<number> {
  if (argv[0] === "advice") {
    const { mirrorsAdviceCommand } = await import("./advice-cli.ts");
    return mirrorsAdviceCommand(root, argv.slice(1), io, stdin);
  }
  const parsed = parse(argv);
  if (typeof parsed === "string") {
    io.err(`query mirrors: ${parsed}\n${MIRRORS_USAGE}`);
    return 64;
  }
  if (parsed.refresh) {
    const head = headCommit(root);
    const scope = lastMirrorsScope(root);
    if (head === undefined || (lastMirrors(root)?.commit === head && scope?.commit === head && scope.rules === rulesDigest(root))) return 0;
  }
  // Only HEAD with the default options is what orient may stand on.
  const keep = parsed.rev === undefined && parsed.history && !parsed.all;
  let reading: MirrorReading;
  try {
    reading = await readMirrors(root, { ...(parsed.rev === undefined ? {} : { rev: parsed.rev }), history: parsed.history, all: parsed.all });
  } catch (error) {
    if (!(error instanceof MirrorUnable)) throw error;
    io.err(`query mirrors: ${error.message}`);
    return 1;
  }
  if (keep) {
    try {
      recordMirrors(root, reading);
      // The index write-time advice looks a hook's writes up against, kept beside the reading.
      if (reading.advice !== undefined) recordAdviceIndex(root, reading.advice);
    } catch {
      // A reading that cannot be kept only means orient reads the last one, and the advice the last index.
    }
  }
  const keepCounts = (r: typeof reading): void => {
    try {
      recordCounts(root, r.commit, { rules: r.rules, at: new Date().toISOString(), counts: restatementCounts(r) });
    } catch {
      // Counts that cannot be kept only mean a later reading cannot say what the rules changed.
    }
  };
  if (parsed.refresh) {
    keepCounts(reading);
    return 0;
  }
  let comparison;
  if (parsed.base !== undefined) {
    let base;
    try {
      // Family clustering is history-independent, so base can skip git history and migration scanning while staying exact.
      base = await readMirrors(root, { rev: parsed.base, history: false, migrations: false });
    } catch (error) {
      if (!(error instanceof MirrorUnable)) throw error;
      io.err(`query mirrors: ${error.message}`);
      return 1;
    }
    const earlier = earlierCounts(root, base.commit, base.rules);
    keepCounts(base);
    comparison = compareWithBase(base, reading, earlier);
  }
  keepCounts(reading);
  if (comparison !== undefined && !parsed.json) io.out(`${baseComparisonText(comparison)}\n\n`);
  if (parsed.restatements) io.out(restatementsText(reading, parsed.limit === undefined ? {} : { limit: parsed.limit }));
  else if (parsed.paradigms) io.out(paradigmsText(reading, parsed.limit === undefined ? {} : { limit: parsed.limit }));
  else if (parsed.proposals) io.out(JSON.stringify(proposalsOf(reading.groups), null, 2));
  else {
    // The advice sessions declined, as the config entries that would have silenced it: proposed (filtered against current config), never written.
    const currentTuning = tuningAt(root);
    const tuning = tuningProposals(keptDeclines(root), typeof currentTuning === "string" ? undefined : currentTuning);
    if (parsed.json) io.out(JSON.stringify({ ...reading, advice: undefined, counts: restatementCounts(reading), ...(comparison === undefined ? {} : { base: comparison }), surfaced: reading.groups.filter(surfaced).map((g) => g.rank), alarms: alarmsOf(reading.groups), proposals: proposalsOf(reading.groups), tuning }, null, 2));
    else io.out(`${readingText(reading, { all: parsed.all, ...(parsed.limit === undefined ? {} : { limit: parsed.limit }) })}${tuning.length === 0 ? "" : `\n${tuningText(tuning)}\n`}`);
  }
  return 0;
}
