/**
 * What each hook event delivers for this project: the reading it carries
 * (orient at SessionStart and SubagentStart, the peer feed at prompt and tool
 * boundaries, regulate at Stop and SubagentStop) and what that reading holds
 * here, measured from the same functions the hook itself calls. `hooks
 * status` prints it beneath the wiring, so the person reading it sees what a
 * session will actually be told, not only which commands are installed.
 *
 * There is no per-project override of the hook's text: the lexicon makes the
 * instruction a fixed document the hook points at, and what varies between
 * projects is state (escalations, the spec, work orders, the vocabulary),
 * which is what this reading reports.
 */

import { loadJournal } from "../journal/store.ts";
import { openEscalations } from "../journal/read.ts";
import { loadOrders } from "../journal/work.ts";
import { loadSpecModel } from "../spec/model.ts";
import { CONTEXT_BUDGET, HOOK_EVENTS, changedFiles, economyLineAsked, gapReading, startReading, type GapReading, type HookEvent } from "./hook.ts";
import { gapBaselined, readGapBaseline } from "../readings/scope/gaps.ts";
import { busiestFolder, undeclaredNow } from "../structure/index.ts";
import type { HostStatus } from "./install.ts";
import { deliveredText, loadProjectLexicons, type Coverage } from "../lexicon/index.ts";
import { attention } from "../lexicon/work.ts";

export type Reading = "orient" | "peer feed" | "practice" | "regulate";

export const READING_OF: Record<HookEvent, Reading> = {
  SessionStart: "orient",
  SubagentStart: "orient",
  UserPromptSubmit: "peer feed",
  PreToolUse: "practice",
  PostToolUse: "peer feed",
  Stop: "regulate",
  SubagentStop: "regulate",
};

export interface Delivery {
  event: HookEvent;
  reading: Reading;
  /** One line per thing the event carries, with this project's figures. */
  carries: string[];
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The spec's standing as regulate and orient read it, or why it could not be read. */
function specFigures(root: string): { problems: number; open: number; defects: number; chokepoints: number } | { error: string } {
  try {
    const model = loadSpecModel(root);
    const invariants = model.components.flatMap((c) => c.invariants);
    return {
      problems: model.problems.length,
      open: invariants.filter((i) => i.state === "requirement").length,
      defects: invariants.filter((i) => i.state === "structural defect").length,
      chokepoints: invariants.filter((i) => i.enforcements.some((e) => e.form === "chokepoint")).length,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** What orient says of the vocabulary: the terms it would name now, never a count; nothing is said when nothing is owed. */
function vocabularySignal(coverage: Coverage): string {
  const { undefinedTerms, senses } = attention(coverage);
  const terms = undefinedTerms.slice(0, 5).map((t) => t.term);
  const risky = [...new Set(senses.map((s) => s.term))].slice(0, 3);
  if (terms.length === 0 && risky.length === 0) return "vocabulary signal: nothing now (no recurring term lacks a definition and no sense is at risk), so nothing is injected";
  return `vocabulary signal, named and ranked: ${terms.length ? `undefined ${terms.join(", ")}` : "no undefined term"}; ${risky.length ? `sense at risk ${risky.join(", ")}` : "no sense at risk"}`;
}

/** What orient says of entrance coverage now: how many detected entrances are undeclared and the folder it names, or that it says nothing. */
function undeclaredSignal(root: string): string {
  const state = undeclaredNow(root);
  if (state === undefined) return "entrance coverage: nothing (no spec yet, or nothing detected)";
  if (state.undeclared.length === 0) return `entrance coverage: nothing (all ${state.detected} detected entrances declared)`;
  return `entrance coverage: ${state.undeclared.length} of ${state.detected} detected entrances undeclared, most in ${busiestFolder(state.undeclared)!.folder}`;
}

/** What orient says of the spec gaps now: how many it would name, or why it says nothing. */
function gapSignal(root: string, gaps: GapReading): string {
  if (gaps.fingerprint === undefined) return "spec gaps: nothing (no entrance could be one)";
  if (gaps.now === undefined && gaps.last === undefined) return `spec gaps: not read yet (no Structure reading was ever kept; a stop or session start begins one in the background${gaps.refreshing ? ", one is under way" : ""})`;
  if (gaps.now === undefined) {
    const last = gaps.last!;
    const baseline = readGapBaseline(root);
    const open = last.gaps.filter((g) => !gapBaselined(baseline, g)).length;
    return `spec gaps: ${plural(open, "entrance")} with no traced control named from the reading before the latest changes (${last.at.slice(0, 16).replace("T", " ")} UTC), less those the spec now closes${gaps.refreshing ? "; a new reading is under way" : ""}`;
  }
  const baseline = readGapBaseline(root);
  const open = gaps.now.gaps.filter((g) => !gapBaselined(baseline, g)).length;
  return `spec gaps: ${plural(open, "entrance")} with no traced control named${baseline === undefined ? "" : `, ${plural(gaps.now.gaps.length - open, "more")} held by the adoption baseline`} (reading of ${gaps.now.at.slice(0, 16).replace("T", " ")} UTC)`;
}

/** Every event's delivery for the project at `root`, measured now. */
export async function deliveries(root: string): Promise<Delivery[]> {
  const records = loadJournal(root).records;
  const escalations = openEscalations(records).length;
  const orders = loadOrders(root).filter((o) => o.state === "open" || o.state === "active").length;
  const spec = specFigures(root);
  const { coherence, project } = await loadProjectLexicons(root);
  const gaps = await gapReading(root);
  const start = await startReading(root, {}, undefined, gaps);
  const changed = await changedFiles(root);

  const specLine = "error" in spec
    ? `spec: not readable (${spec.error})`
    : `spec: ${plural(spec.problems, "problem")}, ${plural(spec.open, "open requirement")}`;
  const vocabulary = project === undefined
    ? `vocabulary: Coherence's ${plural(coherence.concepts.length, "concept")}, no project lexicon`
    : `vocabulary: Coherence's ${plural(coherence.concepts.length, "concept")} and the project's ${plural(project.concepts.length, "concept")}`;
  const orient = [
    `escalations awaiting a human: ${escalations} (shown whole, never shortened)`,
    specLine,
    `the session's own work order, when it owns one (${plural(orders, "order")} open or active in the project)`,
    `${vocabulary}, delivered ${deliveredText(start.delivered)}`,
    vocabularySignal(start.coverage),
    gapSignal(root, gaps),
    undeclaredSignal(root),
    "the practices, each with what fires it",
    "the session id with the decide and journal commands, and the rule",
    `size now: ${start.text.length.toLocaleString("en-US")} of ${CONTEXT_BUDGET.toLocaleString("en-US")} characters`,
  ];
  const feed = [
    "subjects of the decisions and escalations other sessions recorded since this session's cursor, twelve at most; never whole records",
    "only a use whose sense an edit put at risk, named; a term an edit makes recur without a definition is held for the stop, and a prompt names one no stop named; silent otherwise",
  ];
  const edit = "error" in spec
    ? "revelation at the edit: none (the spec is not readable)"
    : `revelation at the edit: a written file re-checks those of ${plural(spec.chokepoints, "chokepoint invariant")} it may involve`;
  const changedLine = changed.failure === undefined
    ? `the lexicon check over the changed files (${changed.files.length} now)`
    : `the lexicon check over the changed files (not known now: ${changed.failure})`;
  const debt = "error" in spec ? specLine : `spec: ${plural(spec.problems, "problem")}, ${plural(spec.defects, "structural defect")}, ${plural(spec.open, "open requirement")}`;
  const regulate = [changedLine, debt, "the reminder that an active work order is closed with work close", "the terms this session made recur without a definition, in one line with the declare-or-alias command", "the spec gaps this session touched, advisory", "the first-ranked undeclared entrance in the files it changed, advisory, one line", "practices that fired this session with no enactment since, advisory", economyLineAsked(root) ? "the read trace snapshotted for calibrate, and the economy line over the newest snapshot, advisory (economyLine is on)" : "the read trace snapshotted for calibrate; no economy line (economyLine is off)"];

  const carries: Record<HookEvent, string[]> = {
    SessionStart: orient,
    SubagentStart: [...orient.slice(0, -1), `${orient[orient.length - 1]} (a subagent is oriented as a session is)`],
    UserPromptSubmit: feed,
    PreToolUse: ["a practice whose trigger the tool use about to run fires: whole on its first firing this session, one line after; never blocks the tool"],
    PostToolUse: [...feed, edit, "the read trace: the file a read tool named"],
    Stop: [...regulate, "never refuses: the human is present and decides"],
    SubagentStop: [...regulate, "refuses the stop (exit 2) on a rejected name in a changed file, a spec problem, or a structural defect, unless the session recorded unable naming it"],
  };
  return HOOK_EVENTS.map((event) => ({ event, reading: READING_OF[event], carries: carries[event] }));
}

/** The deliveries under the wiring: an event no agent host wires delivers nothing, and says so. */
export function formatDeliveries(list: Delivery[], statuses: HostStatus[]): string {
  const lines = ["what each event delivers for this project:"];
  for (const d of list) {
    const wired = statuses.filter((s) => s.installed.some((i) => i.event === d.event)).map((s) => s.host);
    if (wired.length === 0) {
      lines.push(`  ${d.event} (${d.reading}): not wired on any agent host; delivers nothing`);
      continue;
    }
    lines.push(`  ${d.event} (${d.reading}) via ${wired.join(", ")}:`);
    for (const c of d.carries) lines.push(`    ${c}`);
  }
  return lines.join("\n") + "\n";
}
