/**
 * The agent query's command surface:
 *
 *   node src/cli.ts query <question> [args...] [--session <id>] [--root <project>]
 *
 * The state comes from the Scope builder through its one chokepoint,
 * `buildScopePage`, so the answer draws on exactly the state the page would
 * embed for the same project; the document it also renders is dropped. The
 * lexicon question reads the same authoritative coverage without the page
 * projection. The economy question needs the instrument: it goes to the
 * economy's own exported closure, which reaches the warm server as the run
 * does, and never to the page state.
 */

import { resolve } from "node:path";
import { takeReadingTurn, type Io } from "../../core/index.ts";
import { readingTurnPath } from "../../adapters/project-config.ts";
import { economyFor, queryEconomyCommand, type EconomyOf } from "../../economy/cli.ts";
import { COHERENCE_LEXICON } from "../../lexicon/index.ts";
import { lexiconCoverage } from "../../lexicon/work.ts";
import { buildScopePage, projectNameOf } from "../scope/build.ts";
import { readEnforcementConfig } from "../../records/index.ts";
import { scannedLanguagesRead } from "../../structure/pure.ts";
import { BUDGET_FLAG_NAMES, budgetFlags, languageServerMemory, readComponentInterfaces, readsOwnBounds, undeclaredNow, type InterfaceBudget } from "../../structure/index.ts";
import type { LanguageAdapter } from "../../adapters/adapter.ts";
import type { Language } from "../../adapters/index.ts";
import { ladderOf } from "../../plugins/languages.ts";
import { RemoteAdapter, recordedServers } from "../../enforcement/server.ts";
import type { InterfaceReading } from "../scope/model.ts";
import { withWarmAdapters } from "../../enforcement/run.ts";
import { currentGaps, gapBaselined, lastGaps, readAndRecord, readGapBaseline } from "../scope/gaps.ts";
import { releaseStructureRefresh, structureRefreshFoundNoServer } from "../../structure/refresh.ts";
import { keptLine } from "../../structure/index.ts";
import { observedCommand } from "../../observation/observed.ts";
import { answer, answerLexicon, QUERY_USAGE } from "./query.ts";
import { practiceAnswer } from "../../lifecycle/practice-delivery.ts";
import { practiceStoryText } from "../scope/practices.ts";
import { loadPractices, loadSpec, loadWork } from "../scope/build.ts";
import { loadJournal } from "../../journal/store.ts";
import { convergenceCommand } from "../../journal/convergence.ts";

export { QUERY_USAGE };

/** What the command line reaches beyond the page state; a test hands in a closure that needs no instrument. */
export interface QueryDependencies {
  economy: EconomyOf;
  /** Injectable so the full-reading route can be proved without constructing a giant fixture tree. */
  lexicon?: typeof lexiconCoverage;
  /** Injectable so the Structure question can be answered without an instrument. */
  interfaces?: typeof readComponentInterfaces;
}

export const QUERY_DEPENDENCIES: QueryDependencies = { economy: economyFor };

interface Parsed {
  positionals: string[];
  session: string | undefined;
  root: string | undefined;
  /** The interface reading's budget flags (structure), by BUDGET_FLAG_NAMES. */
  budget: Map<string, string>;
  warmOnly: boolean;
  background: boolean;
}


function parse(argv: string[]): Parsed {
  const parsed: Parsed = { positionals: [], session: undefined, root: undefined, budget: new Map(), warmOnly: false, background: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const flag = arg.startsWith("--") ? arg.slice(2).split("=")[0]! : "";
    if (arg === "--background") {
      parsed.background = true;
      continue;
    }
    if (arg === "--session" || arg === "--root") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      if (arg === "--session") parsed.session = value;
      else parsed.root = value;
      i += 1;
    } else if (arg.startsWith("--session=")) parsed.session = arg.slice("--session=".length);
    else if (arg.startsWith("--root=")) parsed.root = arg.slice("--root=".length);
    else if (BUDGET_FLAG_NAMES.includes(flag)) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (value === undefined || value === "") throw new Error(`--${flag} needs a value`);
      parsed.budget.set(flag, value);
    } else if (arg === "--warm-only") parsed.warmOnly = true;
    else if (arg.startsWith("--")) throw new Error(`unknown flag ${arg}`);
    else parsed.positionals.push(arg);
  }
  return parsed;
}

export async function queryCommand(argv: string[], io: Io, deps: QueryDependencies = QUERY_DEPENDENCIES): Promise<number> {
  // The observed question reads the observation store, never the page state, and takes its own flags.
  if (argv[0] === "observed") return observedCommand(io.cwd, argv.slice(1), io);
  // The practice question reads the practice files and the journal's enactments, never the page state.
  if (argv[0] === "practice") {
    const given = argv.slice(1).join(" ").trim() || undefined;
    // With no practice named, the same story the Practices view opens with.
    if (given === undefined) {
      const root = resolve(io.cwd);
      io.out(practiceStoryText({ practices: loadPractices(root), spec: loadSpec(root), journal: { records: loadJournal(root).records, damaged: [], work: loadWork(root) } }));
      return 0;
    }
    const answered = practiceAnswer(io.cwd, given);
    (answered.code === 0 ? io.out : io.err)(answered.text.trimEnd());
    return answered.code;
  }
  // The economy question reads the instrument and git, never the page state, and takes its own flags (--changed, --since).
  if (argv[0] === "economy") return queryEconomyCommand(argv.slice(1), io, deps.economy);
  // The mirrors question reads git objects at a revision, never the page state; loaded on demand, so no other question loads the reading.
  if (argv[0] === "mirrors") return (await import("../mirrors/cli.ts")).mirrorsCommand(resolve(io.cwd), argv.slice(1), io);
  // The gaps question reads the kept Structure reading and adoption baseline directly, supporting --json.
  if (argv[0] === "gaps") return gapsQueryCommand(resolve(io.cwd), argv.slice(1), io);
  // The undeclared question detects uncovered entrances directly from the tree, supporting --json.
  if (argv[0] === "undeclared") return undeclaredQueryCommand(resolve(io.cwd), argv.slice(1), io);
  // The convergence question reads the journal, the spec model, the history and the hook times, never the page state.
  if (argv[0] === "convergence") return convergenceCommand(resolve(io.cwd), argv.slice(1), io);
  let parsed: Parsed;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.err(`query: ${error instanceof Error ? error.message : String(error)}\n${QUERY_USAGE}`);
    return 64;
  }
  const [question, ...args] = parsed.positionals;
  if (question === undefined) {
    io.err(`query: which question?\n${QUERY_USAGE}`);
    return 64;
  }
  const root = resolve(parsed.root ?? io.cwd);
  // Reached when --root or --session came before the question; the economy's own flags must follow it.
  if (question === "economy") return queryEconomyCommand([...args, "--root", root], io, deps.economy);
  if (question === "lexicon") {
    // Never go through buildScopePage: an omitted page term still needs full CLI access.
    const result = args.length !== 1 || args[0]!.trim() === ""
      ? { text: "query lexicon needs one term", code: 64 }
      : answerLexicon(await (deps.lexicon ?? lexiconCoverage)(root), args);
    if (result.code === 0) io.out(result.text);
    else io.err(result.text);
    return result.code;
  }
  const budget = budgetFlags(parsed.budget);
  if (typeof budget === "string") {
    io.err(`query: ${budget}\n${QUERY_USAGE}`);
    return 64;
  }
  if (question === "structure" && parsed.background) {
    if (!takeReadingTurn(readingTurnPath(root))) {
      releaseStructureRefresh(root, process.pid);
      return 0;
    }
    await (deps.interfaces !== undefined ? deps.interfaces(root, undefined, { budget }) : readStructure(root, budget, parsed.warmOnly));
    return 0;
  }
  // The page embeds a bounded window of runs and journal records; an answer reads every one.
  const { state } = await buildScopePage({
    root,
    lexiconPath: COHERENCE_LEXICON,
    project: projectNameOf(root),
    window: false,
    // Only the Structure question needs every component interface, read through the language adapter.
    // The real reading is kept for the hooks (gaps.ts); an injected one is a test's, and never kept.
    ...(question === "structure" ? { componentInterfaces: deps.interfaces !== undefined ? await deps.interfaces(root, undefined, { budget }) : await readStructure(root, budget, parsed.warmOnly) } : {}),
  });
  // What the reading reused of the language server's kept answers, and what it asked anew: never reused silently.
  const kept = state.componentInterfaces.kind === "read" ? keptLine(state.componentInterfaces.kept) : undefined;
  if (kept !== undefined) io.err(kept);
  const result = answer(state, question, args, { session: parsed.session });
  if (result.code === 0) io.out(result.text);
  else io.err(result.text);
  return result.code;
}

const STRUCTURE_WITHOUT_SERVER = "no language server was loaded for this project, and a warm-only reading starts none";

/** Why a warm-only reading left a language unread: no server loaded, which a later run can find, or a language read inside its own bounds, which no warm-only run reads. */
type Unanswered = "no server" | "own bounds";

/**
 * The adapter a warm-only reading reads a language through when it has no
 * server to ask: the reading answers every question it can from the kept
 * answers, and the first one it would have to ask the server finds it not
 * ready, notes why, and leaves the language unread.
 */
function keptAnswersOnly(language: Language, reason: string, unanswered: Set<Unanswered>, why: Unanswered): LanguageAdapter {
  const refuse = (): Promise<never> => Promise.reject(new Error(reason));
  return {
    language,
    ladder: ladderOf(language) ?? { top: "reference-choked", because: reason, rungs: [] },
    ready: async () => {
      unanswered.add(why);
      return { ok: false, reason };
    },
    resolve: refuse,
    references: refuse,
    visibility: refuse,
    refute: refuse,
    testFilter: (via) => via,
    forget: async () => {},
    close: async () => {},
  };
}

/**
 * The reading through the project's warm servers, never a second server
 * beside a check's. Warm-only, as a hook's refresh asks, it starts none: a
 * language with no server loaded, or read inside its own bounds, is read
 * from its kept answers alone, and is left unread, with why noted, only
 * when a question has no kept answer.
 */
function readThroughWarmServers(root: string, budget: Partial<InterfaceBudget>, warmOnly: boolean, unanswered: Set<Unanswered>): Promise<InterfaceReading> {
  return withWarmAdapters(
    root,
    (open) =>
      readComponentInterfaces(
        root,
        async (language) => {
          if (!warmOnly) return readsOwnBounds(root, language) ? undefined : (await open(language)).adapter;
          if (readsOwnBounds(root, language)) return keptAnswersOnly(language, `${language} is read inside its own bounds by a server of its own, and a warm-only reading starts none`, unanswered, "own bounds");
          const opened = await open(language);
          return opened.adapter ?? keptAnswersOnly(language, opened.reason ?? STRUCTURE_WITHOUT_SERVER, unanswered, "no server");
        },
        { budget, memory: warmServerMemory },
      ),
    warmOnly ? { onNoServer: () => STRUCTURE_WITHOUT_SERVER } : {},
  );
}

/**
 * The reading recorded for the tree, only when every language answered: a
 * warm-only run that had to ask a server no one loaded marks its refresh
 * slot with the warm servers recorded then, so a later hook reads the same
 * tree again once another server is recorded and not before, and one that
 * had to ask a server of a language's own bounds keeps the slot, since no
 * warm-only run reads it.
 */
async function readStructure(root: string, budget: Partial<InterfaceBudget>, warmOnly: boolean): Promise<InterfaceReading> {
  const unanswered = new Set<Unanswered>();
  const reading = await readAndRecord(root, () => readThroughWarmServers(root, budget, warmOnly, unanswered), () => unanswered.size === 0);
  if (unanswered.has("no server")) structureRefreshFoundNoServer(root, process.pid, recordedServers(root));
  return reading;
}

/**
 * A warm server is no child of this process, so its language server's memory
 * is measured from the pid the warm server reports for it: the language
 * server's process tree alone, never the warm server's own process, whose
 * parse store and loaded compiler are no part of the language server's
 * budget. Undefined when the warm server cannot name it.
 */
export async function warmServerMemory(adapter: LanguageAdapter, measure: (pid?: number) => Promise<number | undefined> = languageServerMemory): Promise<number | undefined> {
  if (!(adapter instanceof RemoteAdapter)) return measure(adapter.serverPid?.());
  const { serverPid } = await adapter.status();
  return serverPid === undefined || serverPid === null ? undefined : measure(serverPid);
}

/** Parse `--json` and optional `--root <dir>` for standalone `query gaps` / `query undeclared`. */
function parseSimpleQuery(name: string, argv: readonly string[], defaultRoot: string): { json: boolean; root: string } | string {
  let json = false;
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--root") {
      const value = argv[++i];
      if (value === undefined || value === "") return `query ${name}: --root needs a value`;
      root = resolve(value);
    } else if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (value === "") return `query ${name}: --root needs a value`;
      root = resolve(value);
    } else return `query ${name}: unexpected argument "${arg}"`;
  }
  return { json, root };
}

function gapsQueryCommand(defaultRoot: string, argv: readonly string[], io: Io): number {
  const parsed = parseSimpleQuery("gaps", argv, defaultRoot);
  if (typeof parsed === "string") {
    io.err(`${parsed}\n${QUERY_USAGE}`);
    return 64;
  }
  const fresh = currentGaps(parsed.root);
  const stale = fresh === undefined ? lastGaps(parsed.root) : undefined;
  const reading = fresh ?? stale;
  const status: "fresh" | "stale" | "absent" = fresh !== undefined ? "fresh" : stale !== undefined ? "stale" : "absent";
  let baseline;
  try {
    baseline = readGapBaseline(parsed.root);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) io.out(JSON.stringify({ error: message }, null, 2));
    else io.err(`query gaps: ${message}`);
    return 1;
  }
  const gaps = (reading?.gaps ?? []).map((g) => ({
    ...g,
    baselined: gapBaselined(baseline, g),
  }));
  const baselinedCount = gaps.filter((g) => g.baselined).length;
  const payload = {
    status,
    at: reading?.at ?? null,
    gaps,
    unbaselinedCount: gaps.length - baselinedCount,
    baselinedCount,
    entrances: reading?.entrances.length ?? 0,
    noControl: reading?.noControl ?? 0,
    baselineId: baseline?.id ?? null,
  };
  if (parsed.json) {
    io.out(JSON.stringify(payload, null, 2));
    return 0;
  }
  if (status === "absent") {
    io.out("spec gaps: not read yet; run `query structure` to take a reading");
    return 0;
  }
  const lines = [
    `spec gaps (${status}, at ${payload.at}): ${payload.unbaselinedCount} unbaselined, ${payload.baselinedCount} baselined (${payload.entrances} declared entrances, ${payload.noControl} control: none)`,
  ];
  for (const g of gaps) {
    lines.push(`  ${g.component}/${g.name}  ${g.handler ?? "no handler"}  trust ${g.trust.join(", ") || "unknown"}${g.baselined ? "  [baselined]" : ""}`);
  }
  io.out(lines.join("\n"));
  return 0;
}

function undeclaredQueryCommand(defaultRoot: string, argv: readonly string[], io: Io): number {
  const parsed = parseSimpleQuery("undeclared", argv, defaultRoot);
  if (typeof parsed === "string") {
    io.err(`${parsed}\n${QUERY_USAGE}`);
    return 64;
  }
  const state = undeclaredNow(parsed.root);
  const payload =
    state === undefined
      ? {
          declared: 0,
          detected: 0,
          covered: 0,
          undeclared: [],
          skipping: null,
          languages: scannedLanguagesRead(readEnforcementConfig(parsed.root)),
        }
      : {
          declared: state.declared,
          detected: state.detected,
          covered: state.covered,
          undeclared: state.undeclared,
          skipping: state.skipping ?? null,
          languages: state.languages,
        };
  if (parsed.json) {
    io.out(JSON.stringify(payload, null, 2));
    return 0;
  }
  const lines = [
    `undeclared entrances: ${payload.undeclared.length} undeclared (${payload.declared} declared cover ${payload.covered} of ${payload.detected} detected)`,
  ];
  for (const c of payload.undeclared) {
    lines.push(`  ${c.file}:${c.line}  ${c.symbol === "" ? "(the file)" : c.symbol}  ${c.rule}: ${c.why}`);
  }
  io.out(lines.join("\n"));
  return 0;
}
