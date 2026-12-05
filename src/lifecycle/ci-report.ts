/**
 * The CI check's report (ci.ts, mode comment): one Markdown document for the
 * pull request comment and the job summary, built from what Coherence
 * already holds. For each project (every project a registry lists, when run
 * at its top; else the one project): the spec problems spec --check names,
 * the verdicts of the CI session's run (chokepoints, and totality oracles
 * when the workflow runs them), each enforcement the specs declare that the
 * run never checked, named and counted apart so a zero never covers a rule
 * that was not run, the spec gaps (entrances
 * with outside or unknown trust and no traced control, from the Structure
 * reading, taken when none describes the tree), and the guard failures of
 * the defect floor; and, as a neutral count beneath the findings, how many
 * detected entrances no spec declares, the normal state of a detected
 * entrance and never a finding. Findings never make it fail; it fails only when
 * Coherence did not finish: a project with no run in the session, or a
 * chokepoint the run could not check. Either way the document says so.
 */

import { readFileSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { gitEnvironment, registryOf, registryProblems } from "../adapters/project-config.ts";
import { analyzeBoundariesCore, computeBoundaryDeltaCore, type BoundaryDelta, type BoundaryFinding, type BoundaryReport, type FileBloatDelta, type MetricDelta, type ModuleStateDelta } from "../economy/boundaries.ts";
import { loadRuns, type Form, type RunEntry, type RunRecord } from "../enforcement/record.ts";
import { execFileSync, type Io } from "../core/index.ts";
import { ciDeltaContributorPlugins, customEnginePluginNames, hasCustomBoundariesPlugin, hasCustomMirrorsPlugin } from "../plugins/languages.ts";
import { activeWorkerPlugins, callPluginWorker } from "./plugin-runner.ts";
import { startParsers } from "../plugins/syntax-trees.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { readComponentInterfaces } from "../structure/index.ts";
import { readMirrorsCore } from "../readings/mirrors/mirrors.ts";
import { CLOSE_STEPS, currentGaps, gapsOf, readAndRecord, readGapBaseline, structureState, type Gap } from "../readings/scope/gaps.ts";
import { flowOf } from "../readings/scope/structure-flow.ts";
import { undeclaredOf } from "../structure/index.ts";
import { changedSince } from "../observation/observed.ts";
import { decisionsCoveringComponents, detectSpecCoverageDrift, formatSpecCoverageDrift, type SpecCoverageDriftItem } from "../spec/coverage-drift.ts";
import { loadSpecModel, type SpecModel } from "../spec/model.ts";
import { CI_USAGE, REPORT_MARKER } from "./ci.ts";
import { mayHaveGaps } from "./hook.ts";

/** The spec gaps of one project, or why they are not known. */
export type GapsRead = { gaps: Gap[] } | { unread: string };

/** The files a pull request changed, relative to the project, or why they are not known. */
export type ChangedRead = { files: Set<string> } | { unread: string };

/** The changed files a read holds, or none when there is no read or it failed. */
function changedFiles(changed: ChangedRead | undefined): Set<string> {
  return changed !== undefined && "files" in changed ? changed.files : new Set();
}

/** How the report learns a project's gaps; a test hands in one that needs no language server. */
export type GapReader = (root: string, model: SpecModel) => Promise<GapsRead>;

/** The gaps as orient reads them: the recorded reading when it still describes the tree, else one taken now. */
export const readGaps: GapReader = async (root, model) => {
  if (!mayHaveGaps(root, model)) return { gaps: [] };
  const kept = currentGaps(root);
  if (kept !== undefined) return { gaps: kept.gaps };
  const reading = await readAndRecord(root, () => readComponentInterfaces(root));
  if (reading.kind !== "read") return { unread: reading.because };
  if (reading.partial !== undefined) return { unread: "the Structure reading stopped at its budget, so its routes are partial" };
  if (reading.unanswered !== undefined) return { unread: `the language server could not answer for ${reading.unanswered.map((u) => u.file).join(", ")}, so the Structure reading's routes are partial` };
  const state = structureState(root, reading);
  return { gaps: gapsOf(state, flowOf(state)).gaps };
};

/** The unbaselined component boundary findings of one project, or why they are not known. */
export type BoundariesRead = { findings: BoundaryFinding[] } | { unread: string };

/** Direction-of-travel coherence delta for a pull request (advisory, never blocking). Only genuine base-vs-head deltas belong here. */
export interface CoherenceDelta {
  base: string;
  boundaryFindings?: MetricDelta;
  cycles?: MetricDelta;
  gravityWells?: MetricDelta;
  restatements?: MetricDelta;
  maxFanOutIncrease?: { file: string; before: number; after: number };
  fileBloat?: FileBloatDelta[];
  moduleStateGrowth?: ModuleStateDelta[];
  /** Components that added substantial runtime surface without a matching spec update (advisory). */
  specCoverageDrift?: SpecCoverageDriftItem[];
  /** Advisory Markdown bullet lines contributed by `contributes: { ciDelta: true }` plugins. */
  pluginLines?: string[];
}

export interface ProjectReport {
  /** Relative to where the report ran, with forward slashes ("." for there). */
  name: string;
  model: SpecModel;
  /** The session's runs in this project, oldest first. */
  runs: RunRecord[];
  gaps: GapsRead;
  /** Gap keys the adoption baseline holds. */
  baselined: Set<string>;
  /** Unbaselined component boundary findings (cycles, layer violations, surface reach-ins), when computed. */
  boundaries?: BoundariesRead | undefined;
  /** Direction-of-travel coherence delta against base, when computed. */
  delta?: CoherenceDelta | undefined;
  /** Undefined when the report was given no base to diff against. */
  changed?: ChangedRead | undefined;
  /** The detected entrances and how many of them no spec declares; undefined when nothing was detected. */
  entrances?: { detected: number; undeclared: number } | undefined;
}

export interface Report {
  markdown: string;
  /** Why Coherence did not finish, one line each; empty when it did. */
  unfinished: string[];
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function cell(text: string): string {
  // Inline code cannot hold a backtick; the rest of the text is escaped where Markdown would read it.
  return text.replace(/[\\`*_<>|[\]]/g, (c) => `\\${c}`);
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The session's verdicts, the latest per enforcement (bullet and form): a rerun replaces an earlier verdict. */
function sessionEntries(runs: readonly RunRecord[]): RunEntry[] {
  const latest = new Map<string, RunEntry>();
  for (const run of runs) for (const entry of run.invariants) latest.set(`${entry.component}\u0000${entry.name}\u0000${entry.form}`, entry);
  return [...latest.values()];
}

/** One verdict per bullet the session checked: fail when any of its forms failed, not run when none failed and one was not run, else pass. */
function bulletVerdicts(runs: readonly RunRecord[]): Map<string, RunEntry["verdict"]> {
  const out = new Map<string, RunEntry["verdict"]>();
  const rank = { pass: 0, "not run": 1, fail: 2 } as const;
  for (const e of sessionEntries(runs)) {
    const key = `${e.component}\u0000${e.name}`;
    const had = out.get(key);
    if (had === undefined || rank[e.verdict] > rank[had]) out.set(key, e.verdict);
  }
  return out;
}

/** An enforcement the spec declares that the session's run never checked: a totality oracle, when the workflow runs only chokepoints. */
interface NotRunHere {
  component: string;
  name: string;
  form: Form;
  /** The test a totality oracle names; undefined for a chokepoint. */
  via: string | undefined;
}

/** Each enforcement the spec declares with no verdict of its form in the session's runs, once per bullet and form; none when the session recorded no run at all, which is said as unfinished instead. */
function notRunHere(model: SpecModel, runs: readonly RunRecord[]): NotRunHere[] {
  if (runs.length === 0) return [];
  const checked = new Set(sessionEntries(runs).map((e) => `${e.component}\u0000${e.name}\u0000${e.form}`));
  const out: NotRunHere[] = [];
  for (const component of model.components) {
    for (const invariant of component.invariants) {
      const forms = new Map<Form, string | undefined>();
      for (const e of invariant.enforcements) if (!forms.has(e.form)) forms.set(e.form, e.form === "totality oracle" ? e.via : undefined);
      for (const [form, via] of forms) if (!checked.has(`${component.folder}\u0000${invariant.name}\u0000${form}`)) out.push({ component: component.folder, name: invariant.name, form, via });
    }
  }
  return out;
}

/** A bullet as <component>/<name>, the entry component's without its "./". */
function bullet(e: { component: string; name: string }): string {
  return e.component === "." ? e.name : `${e.component}/${e.name}`;
}

const MARK = { fail: "✕", "not run": "○" } as const;

const CHANGED_HERE = " · 📍 **changed in this pull request**";

/** A section's bold heading with its icon and finding count, e.g. "**📄 Spec file errors (1)**". */
function heading(icon: string, name: string, count: number): string {
  return `**${icon} ${name} (${count})**`;
}

/** A section's bold label with its icon, ending in a colon, for a line that explains itself rather than counting findings. */
function label(icon: string, name: string): string {
  return `**${icon} ${name}:**`;
}

/** Text a familiar reader can skip, folded under a summary line; GitHub needs the blank lines to read Markdown inside it. */
function folded(summary: string, ...paragraphs: string[]): string[] {
  return ["<details>", `<summary>${summary}</summary>`, "", ...paragraphs.flatMap((paragraph) => [paragraph, ""]), "</details>", ""];
}

const HOW_TO_FIX = "What this means and how to fix it";

/** A blank line then a folded "what this means and how to fix it" explanation; the shape every findings section repeats. */
function howToFix(...paragraphs: string[]): string[] {
  return ["", ...folded(HOW_TO_FIX, ...paragraphs)];
}

/** A blank line then a folded explanation that only says what a finding means, with no fix to promise. */
function whatThisMeans(...paragraphs: string[]): string[] {
  return ["", ...folded("What this means", ...paragraphs)];
}

/** Text as one Markdown code span whatever it holds: a fence longer than its longest run of backticks, padded where it starts or ends with one. */
function code(text: string): string {
  const flat = text.replace(/\r?\n/g, " ");
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** The route's stops after its first, where the entrance is declared, as a short plain clause, e.g. " It reaches: `store`."; empty when the route goes no further. */
function routeReach(g: Gap): string {
  const rest = g.route.stops.slice(1);
  return rest.length === 0 ? "" : ` It reaches: ${code(rest.join(" -> "))}.`;
}

/** One project's section, and why its part did not finish. */
function projectSection(p: ProjectReport, session: string, showHeading: boolean): { lines: string[]; unfinished: string[]; touched: number } {
  const lines: string[] = [];
  const unfinished: string[] = [];
  let touched = 0;
  const changed = changedFiles(p.changed);
  const mark = (...files: (string | undefined)[]): string => {
    if (!files.some((f) => f !== undefined && changed.has(f))) return "";
    touched++;
    return CHANGED_HERE;
  };
  const where = p.name === "." ? "" : ` in ${p.name}`;
  if (showHeading) lines.push(`### ${cell(p.name)}`, "");

  if (p.model.problems.length > 0) {
    const runIn = p.name === "." ? "" : ` in ${code(p.name)}`;
    lines.push(heading("📄", "Spec file errors", p.model.problems.length), "");
    for (const problem of p.model.problems) lines.push(`- ${code(`${problem.file}:${problem.line}`)} ${cell(problem.message)}${mark(problem.file)}`);
    lines.push(...howToFix(`Coherence cannot read these lines in the spec files. Fix each line. Then run \`npx --no -- coherence spec --check\`${runIn} again.`));
  }

  const entries = sessionEntries(p.runs);
  if (p.runs.length === 0) {
    unfinished.push(`no check run was recorded for session ${session}${where}`);
    lines.push(`${label("⛔", "Rules")} Coherence has no record of running its check (session ${code(session)})${where}, so it did not check the rules.`, "");
  } else {
    const fails = entries.filter((e) => e.verdict === "fail");
    const notRun = entries.filter((e) => e.verdict === "not run");
    if (fails.length > 0) {
      lines.push(heading("⛔", "Broken rules", fails.length), "");
      for (const e of fails) {
        lines.push(`- ${MARK.fail} ${code(bullet(e))}: ${cell(e.reason)}${mark(...e.files, ...e.bypasses.map((b) => b.file))}`);
        for (const b of e.bypasses.slice(0, BYPASSES)) lines.push(`  - used without the function at ${code(`${b.file}:${b.line}`)}, in ${cell(b.symbol)}`);
        if (e.bypasses.length > BYPASSES) lines.push(`  - and ${e.bypasses.length - BYPASSES} more. To see all of them, run \`npx --no -- coherence run --form chokepoint\`.`);
      }
      const fix: string[] = [];
      if (fails.some((e) => e.form === "chokepoint")) fix.push(`${fails.some((e) => e.form !== "chokepoint") ? "Some of these rules say" : "Each of these rules says"} that some code or data must only be used through one function. The code above uses it without that function. Fix the code so it uses the function. If the rule is wrong, fix the rule in the spec.`);
      if (fails.some((e) => e.form === "totality oracle")) fix.push(`${fails.some((e) => e.form !== "totality oracle") ? "Some of these rules are" : "Each of these rules is"} checked by a test, and the test failed. Fix the code so the test passes. If the rule is wrong, fix the rule in the spec and its test.`);
      lines.push(...howToFix(...fix));
    }
    if (notRun.length > 0) {
      lines.push(heading("⏸️", "Rules Coherence could not check", notRun.length), "");
      for (const e of notRun) lines.push(`- ${MARK["not run"]} ${code(bullet(e))}: ${cell(e.reason)}`);
      lines.push("");
    }
    for (const e of notRun) unfinished.push(`rule ${bullet(e)}${where} was not checked: ${e.reason}`);
    const skipped = notRunHere(p.model, p.runs);
    if (skipped.length > 0) {
      lines.push(heading("🧪", "Rules this check did not run", skipped.length), "");
      for (const s of skipped) lines.push(`- ${MARK["not run"]} ${code(bullet(s))}: ${s.via === undefined ? "a rule about which function code must use" : `checked by the test ${code(s.via)}`}`);
      const tests = skipped.some((s) => s.form === "totality oracle");
      lines.push(
        ...whatThisMeans(
          "This check did not run these rules, so it cannot say if they hold. They are not counted as broken, and they are not counted as passing.",
          ...(tests ? [`This check does not run the project's tests. To check these rules here, add a step after the project's tests are set up: \`npx --no -- coherence run --form totality-oracle --session "ci-\${{ github.run_id }}" --agent ci\`${p.name === "." ? "" : `, in ${code(p.name)}`}. Put it before the step that writes the report.`] : []),
        ),
      );
    }
  }

  if ("unread" in p.gaps) {
    lines.push(`${label("🚪", "Unchecked inputs")} Coherence could not trace the code: ${cell(p.gaps.unread)}.`, "");
  } else {
    const open = p.gaps.gaps.filter((g) => !p.baselined.has(`${g.component}\u0000${g.name}`));
    const held = p.gaps.gaps.length - open.length;
    if (open.length > 0) {
      const older = held === 0 ? "" : held === 1 ? " 1 more place was already like this when Coherence was added. This list does not show it." : ` ${held} more places were already like this when Coherence was added. This list does not show them.`;
      lines.push(heading("🚪", "Unchecked inputs", open.length), "");
      for (const g of open) {
        const from = g.trust.length === 0 ? "The spec does not say where the input comes from." : `The input comes from: ${cell(g.trust.join(", "))}.`;
        lines.push(`- **${cell(g.name)}** in ${code(g.specPath)}. ${from}${routeReach(g)}${mark(g.file, g.specPath)}`);
      }
      lines.push(
        ...howToFix(
          `Input from outside this code comes in at these places. The spec does not say what checks that input.${older}`,
          "To close one of these, find the place by its name in the `## entrances` section of its spec file. Add one line under it:",
          CLOSE_STEPS.map((step) => `- ${step}`).join("\n"),
          'To get the line to add, run `npx --no -- coherence scaffold control "<name>"`.',
        ),
      );
    }
  }

  if (p.boundaries !== undefined) {
    if ("unread" in p.boundaries) {
      lines.push(`${label("🧱", "Component boundaries")} Coherence could not check component boundaries: ${cell(p.boundaries.unread)}.`, "");
    } else if (p.boundaries.findings.length > 0) {
      const runIn = p.name === "." ? "" : ` in ${code(p.name)}`;
      lines.push(heading("🧱", "Component boundary findings", p.boundaries.findings.length), "");
      for (const f of p.boundaries.findings.slice(0, BOUNDARY_SHOWN)) {
        lines.push(`- [${cell(f.kind)}] ${code(`${f.fromFile} -> ${f.toFile}`)}: ${cell(f.detail)}${mark(f.fromFile, f.toFile)}`);
      }
      if (p.boundaries.findings.length > BOUNDARY_SHOWN) {
        lines.push(`- and ${p.boundaries.findings.length - BOUNDARY_SHOWN} more. Run \`npx --no -- coherence boundaries --check\`${runIn} to see all of them.`);
      }
      lines.push(...howToFix(`These imports cross component boundaries (cycles, declared layers, or exposed surfaces). Fix the imports or update the component specs, then run \`npx --no -- coherence boundaries --check\`${runIn} again.`));
    }
  }

  const failures = p.model.defects?.guardFailures ?? [];
  if (failures.length > 0) {
    lines.push(heading("🐛", "Bugs that came back", failures.length), "");
    for (const g of failures) lines.push(`- ${code(g.id)}: kind ${code(g.class)}. Guard: ${code(g.guard)}, added when ${code(g.resolution)} closed ${code(g.guardedBy)}.`);
    lines.push(...whatThisMeans("A guard is a rule that was added to stop one kind of bug. These bugs came back after their guard was added. Find out why the guard did not stop each one. Coherence cannot tell if this pull request caused them."));
  }
  if (p.delta !== undefined) {
    const deltaLines = formatCoherenceDeltaLines(p.delta);
    if (deltaLines.length > 0) {
      lines.push(`**📈 Coherence delta** (vs ${code(p.delta.base.slice(0, 7))}, advisory)`, "", ...deltaLines, "");
    }
  }
  return { lines, unfinished, touched };
}

function deltaArrow(d: MetricDelta): string {
  const diff = d.after - d.before;
  if (diff === 0) return `${d.after}`;
  return `${d.before} → ${d.after} (${diff > 0 ? `+${diff}` : String(diff)})`;
}

function formatCoherenceDeltaLines(delta: CoherenceDelta): string[] {
  const out: string[] = [];
  if (delta.boundaryFindings !== undefined && delta.boundaryFindings.before !== delta.boundaryFindings.after) {
    out.push(`- Component boundary findings: ${deltaArrow(delta.boundaryFindings)}`);
  }
  if (delta.cycles !== undefined && delta.cycles.before !== delta.cycles.after) {
    out.push(`- Component cycles: ${deltaArrow(delta.cycles)}`);
  }
  if (delta.gravityWells !== undefined && delta.gravityWells.before !== delta.gravityWells.after) {
    out.push(`- Gravity wells: ${deltaArrow(delta.gravityWells)}`);
  }
  if (delta.restatements !== undefined && delta.restatements.before !== delta.restatements.after) {
    out.push(`- Unheld restatements: ${deltaArrow(delta.restatements)}`);
  }
  if (delta.maxFanOutIncrease !== undefined) {
    const f = delta.maxFanOutIncrease;
    out.push(`- Cross-component fan-out increased: ${code(f.file)} (${f.before} → ${f.after} components, +${f.after - f.before})`);
  }
  if (delta.fileBloat !== undefined && delta.fileBloat.length > 0) {
    const shown = delta.fileBloat.slice(0, 3).map((b) => `${code(b.file)} (${b.beforeLines} → ${b.afterLines} lines, +${b.afterLines - b.beforeLines})`);
    const more = delta.fileBloat.length > 3 ? `, +${delta.fileBloat.length - 3} more` : "";
    out.push(`- Single-file growth above ceiling: ${shown.join(", ")}${more}`);
  }
  if (delta.moduleStateGrowth !== undefined && delta.moduleStateGrowth.length > 0) {
    const shown = delta.moduleStateGrowth.slice(0, 3).map((s) => `${code(s.file)} (${s.beforeStores} → ${s.afterStores} mutable stores: ${s.addedNames.slice(0, 3).join(", ")})`);
    const more = delta.moduleStateGrowth.length > 3 ? `, +${delta.moduleStateGrowth.length - 3} more` : "";
    out.push(`- Mutable module-level state grew: ${shown.join(", ")}${more}`);
  }
  if (delta.specCoverageDrift !== undefined && delta.specCoverageDrift.length > 0) {
    out.push(`- ${cell(formatSpecCoverageDrift(delta.specCoverageDrift))}`);
  }
  for (const line of delta.pluginLines ?? []) {
    const trimmed = line.trim();
    if (trimmed !== "") out.push(trimmed.startsWith("- ") ? trimmed : `- ${trimmed}`);
  }
  return out;
}

/** How many bypass sites one verdict lists before it counts the rest. */
const BYPASSES = 5;

/** How many component boundary findings one project lists before counting the rest. */
const BOUNDARY_SHOWN = 12;

/** Where the report read changed files: each project, and the registry top when it has problems of its own. */
interface ChangedWhere {
  where: string;
  changed: ChangedRead | undefined;
}

/** The colour GitHub gives a quoted alert block: green, blue, purple, or yellow. */
type AlertKind = "TIP" | "NOTE" | "IMPORTANT" | "WARNING";

/** Sentences as one GitHub alert block, a quoted blank line between them. */
function alert(kind: AlertKind, sentences: readonly string[]): string[] {
  return [`> [!${kind}]`, ...sentences.flatMap((sentence, i) => (i === 0 ? [`> ${sentence}`] : [">", `> ${sentence}`])), ""];
}

/** Whether there is anything to fix, and which findings this pull request's own files hold, when the report knows them. */
function findingsLead(projects: readonly ProjectReport[], reads: readonly ChangedWhere[], findings: number, touched: number, unfinished: readonly string[], skipped: number): string[] {
  const unran = skipped === 0 ? [] : [`This check did not run ${plural(skipped, "rule")}, so ${skipped === 1 ? "it is" : "they are"} not counted above. ${skipped === 1 ? "It is" : "They are"} listed under 🧪 below.`];
  if (findings === 0) {
    if (unfinished.length > 0 || projects.some((p) => "unread" in p.gaps || (p.boundaries !== undefined && "unread" in p.boundaries))) return alert("WARNING", ["Coherence could not check everything. This list can be incomplete.", ...unran]);
    // "Nothing to fix" over rules that were never run would read as their pass: said only when every rule the specs enforce was checked.
    if (skipped > 0) return alert("NOTE", ["Nothing to fix in what this check ran.", ...unran]);
    return alert("TIP", ["Nothing to fix."]);
  }
  const changed = reads.filter((r) => r.changed !== undefined);
  if (changed.length === 0) return alert("NOTE", ["These findings do not make this check fail. Some findings can come from files that this pull request does not change.", ...unran]);
  const sentences = ["These findings do not make this check fail."];
  const allRead = changed.every((r) => "files" in r.changed!);
  for (const r of changed) if ("unread" in r.changed!) sentences.push(`Coherence could not find the files that this pull request changes${r.where}: ${cell(r.changed.unread)}.`);
  if (changed.some((r) => "files" in r.changed!)) {
    if (touched === 0) sentences.push(allRead ? "None of these findings are in files that this pull request changes. You do not need to fix them in this pull request." : "None of the findings that Coherence could check are in files that this pull request changes.");
    else if (touched === 1) sentences.push("1 finding is in a file that this pull request changes. It has the mark 📍 **changed in this pull request**.");
    else sentences.push(`${touched} findings are in files that this pull request changes. They have the mark 📍 **changed in this pull request**.`);
  }
  return alert(touched > 0 ? "IMPORTANT" : "NOTE", [...sentences, ...unran]);
}

/** Whether a registry problem's file is one this pull request changed. */
function registryMark(problem: { file: string }, changed: ChangedRead | undefined): string {
  return changedFiles(changed).has(problem.file) ? CHANGED_HERE : "";
}

/** What Coherence is, in one place, for a reader who has not met it. */
const ABOUT = "Coherence compares the code with its spec files (`*.spec.md`). A spec file lists the rules for one part of the code.";

/** The report over the projects, with the registry's own problems when the report ran at its top. */
export function renderReport(
  projects: readonly ProjectReport[],
  session: string,
  registry: { problems: { file: string; message: string }[]; changed: ChangedRead | undefined } | undefined,
): Report {
  const unfinished: string[] = [];
  const sections: string[] = [];
  let touched = 0;
  for (const p of projects) {
    const section = projectSection(p, session, projects.length > 1 || p.name !== ".");
    sections.push(...section.lines);
    unfinished.push(...section.unfinished);
    touched += section.touched;
  }
  const registryMarks = (registry?.problems ?? []).map((problem) => registryMark(problem, registry?.changed));
  touched += registryMarks.filter((m) => m !== "").length;
  const problems = projects.reduce((n, p) => n + p.model.problems.length, 0) + (registry?.problems.length ?? 0);
  const byBullet = projects.map((p) => bulletVerdicts(p.runs));
  const fails = byBullet.reduce((n, b) => n + [...b.values()].filter((v) => v === "fail").length, 0);
  const skipped = projects.reduce((n, p) => n + new Set(notRunHere(p.model, p.runs).map((s) => `${s.component}\u0000${s.name}`)).size, 0);
  const gaps = projects.reduce((n, p) => n + ("gaps" in p.gaps ? p.gaps.gaps.filter((g) => !p.baselined.has(`${g.component}\u0000${g.name}`)).length : 0), 0);
  const boundaries = projects.reduce((n, p) => n + (p.boundaries !== undefined && "findings" in p.boundaries ? p.boundaries.findings.length : 0), 0);
  const guards = projects.reduce((n, p) => n + (p.model.defects?.guardFailures.length ?? 0), 0);
  const components = projects.reduce((n, p) => n + p.model.counts.components, 0);
  const rules = projects.reduce((n, p) => n + p.model.counts.bullets, 0);
  const checked = byBullet.reduce((n, b) => n + b.size, 0);
  const passing = byBullet.reduce((n, b) => n + [...b.values()].filter((v) => v === "pass").length, 0);
  const read = `This check read ${plural(components, "part of the code", "parts of the code")} and ${plural(rules, "rule")}.`;
  const ran = checked === 0 ? "" : ` It checked ${plural(checked, "rule")}. ${plural(passing, "rule")} ${passing === 1 ? "passes" : "pass"}.`;
  const head = [REPORT_MARKER, "## Coherence", ""];
  const detected = projects.reduce((n, p) => n + (p.entrances?.detected ?? 0), 0);
  const undeclared = projects.reduce((n, p) => n + (p.entrances?.undeclared ?? 0), 0);
  // Undeclared is the normal state of a detected entrance, never a finding: a plain count beneath the findings, no icon and no alert, so it stays in view without reading as a fault.
  const surface = undeclared === 0 ? [] : [`Specs describe ${detected - undeclared} of the ${plural(detected, "place")} where work comes into the code. The other ${undeclared} ${undeclared === 1 ? "is" : "are"} not described yet. That is normal, and ${undeclared === 1 ? "it is" : "they are"} not counted above.`, ""];
  head.push(
    `**📄 ${plural(problems, "spec file error")} · ⛔ ${plural(fails, "broken rule")}${skipped === 0 ? "" : ` · 🧪 ${plural(skipped, "rule")} not run here`}${boundaries === 0 ? "" : ` · 🧱 ${plural(boundaries, "boundary finding")}`} · 🚪 ${plural(gaps, "unchecked input")} · 🐛 ${plural(guards, "bug that came back", "bugs that came back")}**${projects.length > 1 ? ` in ${plural(projects.length, "project")}` : ""}`,
    "",
    ...surface,
    ...folded("What is Coherence?", ABOUT, read + ran),
  );
  const reads: ChangedWhere[] = projects.map((p) => ({ where: p.name === "." ? "" : ` in ${cell(p.name)}`, changed: p.changed }));
  if (registry !== undefined && registry.problems.length > 0) reads.push({ where: " for the list of projects in `coherence.config.json`", changed: registry.changed });
  head.push(...findingsLead(projects, reads, problems + fails + boundaries + gaps + guards, touched, unfinished, skipped));
  if (unfinished.length > 0) {
    head.push("> [!WARNING]", "> Coherence did not finish. This report is not complete, and the check fails:");
    for (const line of unfinished) head.push(`> - ${cell(line)}`);
    head.push("");
  }
  if (registry !== undefined && registry.problems.length > 0) {
    head.push(heading("⚙️", "Project list errors", registry.problems.length), "");
    registry.problems.forEach((problem, i) => head.push(`- ${code(problem.file)} ${cell(problem.message)}${registryMarks[i]}`));
    head.push("", ...folded(HOW_TO_FIX, "Coherence cannot read the list of projects in `coherence.config.json`. Fix each line above."));
  }
  const markdown = [...head, ...sections].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
  return { markdown, unfinished };
}

/** Build the report for `root`: every project a registry lists when `root` is its top, else `root` itself. */
export async function buildReport(given: string, session: string, readGapsOf: GapReader = readGaps, base?: string): Promise<Report> {
  const root = realOr(given);
  const registry = registryOf(root);
  // At a registry's top, which is no project of its own, the report covers every listed project, as spec --check and run do there.
  const atTop = registry !== undefined && !registry.leaves.includes(root) && registry.top === root;
  const roots = atTop ? registry.leaves : [root];
  const projects: ProjectReport[] = [];
  for (const project of roots) {
    const model = loadSpecModel(project);
    const runs = loadRuns(project).records.filter((r) => r.session === session);
    const baseline = readGapBaseline(project);
    const boundaryResult = await readBoundariesOf(project, model);
    const changed = base === undefined ? undefined : changedRead(changedSince(project, base));
    const name = relative(root, project).split(sep).join("/") || ".";
    const delta =
      base !== undefined && changed !== undefined && "files" in changed
        ? await readCoherenceDelta(project, base, [...changed.files], model, boundaryResult?.report, name)
        : undefined;
    projects.push({
      name,
      model,
      runs,
      gaps: await readGapsOf(project, model),
      baselined: baseline?.entrances ?? new Set(),
      ...(boundaryResult === undefined ? {} : { boundaries: boundaryResult.read }),
      ...(delta === undefined ? {} : { delta }),
      changed,
      entrances: entrancesOf(project, model),
    });
  }
  return renderReport(projects, session, atTop ? { problems: registryProblems(registry.top), changed: base === undefined ? undefined : changedRead(changedSince(root, base)) } : undefined);
}

/** Per-plugin deadline for custom engine plugins (`boundaries`, `mirrors`) inside `ci report` (generous for large monorepos while still terminating infinite loops). */
export const CI_ENGINE_PLUGIN_TIMEOUT_MS = 120_000;
/** @deprecated Use `CI_ENGINE_PLUGIN_TIMEOUT_MS`. */
export const CI_BOUNDARIES_PLUGIN_TIMEOUT_MS = CI_ENGINE_PLUGIN_TIMEOUT_MS;

/** Unbaselined component boundary findings (and the full report for delta reuse) for one project; undefined for a single-component project. */
async function readBoundariesOf(root: string, model: SpecModel): Promise<{ read: BoundariesRead; report?: BoundaryReport } | undefined> {
  if (model.components.length < 2) return undefined;
  try {
    try {
      readEnforcementConfig(root);
    } catch {
      // Fall back to default built-in boundaries if config is unreadable.
    }
    if (hasCustomBoundariesPlugin(root)) {
      const label = customEnginePluginNames("boundaries", root).join(", ") || "boundaries";
      const res = await callPluginWorker<BoundaryReport>({
        root,
        scope: "boundaries",
        pluginName: label,
        timeoutMs: CI_ENGINE_PLUGIN_TIMEOUT_MS,
        payload: {
          op: "boundariesAnalyze",
          root,
          plugins: activeWorkerPlugins(root),
          writeCache: false,
        },
      });
      if (!res.ok) return { read: { unread: `Boundaries plugin "${res.plugin}" failed: ${res.reason}` } };
      return { read: { findings: res.value.findings.filter((f) => !f.baselined) }, report: res.value };
    }
    await startParsers();
    const report = analyzeBoundariesCore(root, { model, writeCache: false });
    return { read: { findings: report.findings.filter((f) => !f.baselined) }, report };
  } catch (error) {
    return { read: { unread: error instanceof Error ? error.message : String(error) } };
  }
}

/** Per-plugin deadline for `contributes.ciDelta` callbacks so a hanging plugin never stalls CI reports. */
export const CI_DELTA_PLUGIN_TIMEOUT_MS = 10_000;

/** Maximum tracked files in a project before `ci report` skips full-tree base/head restatement scans to stay fast on large monorepos. */
const DELTA_MIRRORS_MAX_FILES = 2000;

function trackedFileCount(root: string): number {
  try {
    const out = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", env: gitEnvironment(), stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    let count = 0;
    for (let i = 0; i < out.length; i++) if (out.charCodeAt(i) === 10) count++;
    return count;
  } catch {
    return 0;
  }
}

/**
 * Compute advisory direction-of-travel coherence delta between `base` and HEAD:
 * boundary findings / cycles / gravity wells / changed-file fan-out, plus
 * restatement counts and unfinished/stacked migration status when readable.
 * Never throws or causes CI to fail if `base` is unavailable (e.g. shallow clone).
 */
export async function readCoherenceDelta(
  root: string,
  base: string,
  changed: readonly string[],
  model: SpecModel,
  headBoundaryReport?: BoundaryReport,
  projectName = ".",
): Promise<CoherenceDelta | undefined> {
  let baseResolved = base;
  const delta: CoherenceDelta = { base: baseResolved };
  let hasAny = false;

  if (model.components.length >= 1) {
    try {
      try {
        readEnforcementConfig(root);
      } catch {
        // Fall back to default built-in boundaries if config is unreadable.
      }
      let bDelta: BoundaryDelta | undefined;
      if (hasCustomBoundariesPlugin(root)) {
        const label = customEnginePluginNames("boundaries", root).join(", ") || "boundaries";
        const res = await callPluginWorker<BoundaryDelta | undefined>({
          root,
          scope: "boundaries",
          pluginName: label,
          timeoutMs: CI_ENGINE_PLUGIN_TIMEOUT_MS,
          payload: {
            op: "boundariesComputeDelta",
            root,
            plugins: activeWorkerPlugins(root),
            base,
            changedFiles: [...changed],
            ...(headBoundaryReport === undefined ? {} : { headReport: headBoundaryReport }),
          },
        });
        if (!res.ok) {
          delta.pluginLines = [...(delta.pluginLines ?? []), `Boundaries plugin ${code(res.plugin)} delta failed: ${cell(res.reason)}`];
          hasAny = true;
        } else {
          bDelta = res.value;
        }
      } else {
        await startParsers();
        bDelta = computeBoundaryDeltaCore(root, base, changed, { model, ...(headBoundaryReport === undefined ? {} : { headReport: headBoundaryReport }) });
      }
      if (bDelta !== undefined) {
        baseResolved = bDelta.base;
        delta.base = bDelta.base;
        delta.boundaryFindings = bDelta.findings;
        delta.cycles = bDelta.cycles;
        delta.gravityWells = bDelta.gravityWells;
        if (bDelta.maxFanOutIncrease !== undefined) delta.maxFanOutIncrease = bDelta.maxFanOutIncrease;
        if (bDelta.fileBloat !== undefined && bDelta.fileBloat.length > 0) delta.fileBloat = bDelta.fileBloat;
        if (bDelta.moduleStateGrowth !== undefined && bDelta.moduleStateGrowth.length > 0) delta.moduleStateGrowth = bDelta.moduleStateGrowth;
        hasAny = true;
      }
    } catch (error) {
      if (hasCustomBoundariesPlugin(root)) {
        const reason = error instanceof Error ? error.message : String(error);
        delta.pluginLines = [...(delta.pluginLines ?? []), `Boundaries plugin delta failed: ${cell(reason)}`];
        hasAny = true;
      }
      // Advisory only; never fail report on boundary delta error.
    }
  }

  try {
    if (trackedFileCount(root) <= DELTA_MIRRORS_MAX_FILES) {
      if (hasCustomMirrorsPlugin(root)) {
        const label = customEnginePluginNames("mirrors", root).join(", ") || "mirrors";
        const res = await callPluginWorker<{ baseCommit: string; before: number; after: number }>({
          root,
          scope: "mirrors",
          pluginName: label,
          timeoutMs: CI_ENGINE_PLUGIN_TIMEOUT_MS,
          payload: {
            op: "mirrorsDelta",
            root,
            plugins: activeWorkerPlugins(root),
            base,
          },
        });
        if (!res.ok) {
          delta.pluginLines = [...(delta.pluginLines ?? []), `Mirrors plugin ${code(res.plugin)} delta failed: ${cell(res.reason)}`];
          hasAny = true;
        } else {
          delta.base = res.value.baseCommit;
          delta.restatements = { before: res.value.before, after: res.value.after };
          hasAny = true;
        }
      } else {
        const [headMirrors, baseMirrors] = await Promise.all([
          readMirrorsCore(root, { history: false, migrations: false }),
          readMirrorsCore(root, { rev: base, history: false, migrations: false }),
        ]);
        delta.base = baseMirrors.commit;
        delta.restatements = { before: baseMirrors.restatements.length, after: headMirrors.restatements.length };
        hasAny = true;
      }
    }
  } catch (error) {
    if (hasCustomMirrorsPlugin(root)) {
      const reason = error instanceof Error ? error.message : String(error);
      delta.pluginLines = [...(delta.pluginLines ?? []), `Mirrors plugin delta failed: ${cell(reason)}`];
      hasAny = true;
    }
    // Advisory only: skip mirrors delta when git/base rev is unavailable.
  }

  try {
    readEnforcementConfig(root);
    const deltaPlugins = ciDeltaContributorPlugins(root);
    if (deltaPlugins.length > 0) {
      const pluginLines: string[] = [];
      const allPlugins = activeWorkerPlugins(root);
      for (const plugin of deltaPlugins) {
        const result = await callPluginWorker<string[]>({
          root,
          scope: `ciDelta:${plugin.name}`,
          pluginName: plugin.name,
          timeoutMs: CI_DELTA_PLUGIN_TIMEOUT_MS,
          payload: {
            op: "runCiDelta",
            root,
            plugins: allPlugins,
            plugin,
            context: { root, base: baseResolved, changedFiles: changed, projectName },
          },
        });
        if (!result.ok) {
          pluginLines.push(`Plugin ${code(result.plugin)} ciDelta failed: ${cell(result.reason)}`);
          continue;
        }
        for (const l of result.value) if (l.trim() !== "") pluginLines.push(l);
      }
      if (pluginLines.length > 0) {
        delta.pluginLines = pluginLines;
        hasAny = true;
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    delta.pluginLines = [...(delta.pluginLines ?? []), `Plugin ciDelta setup failed: ${cell(reason)}`];
    hasAny = true;
  }

  try {
    const coveredComponents = decisionsCoveringComponents(root, { changedFiles: changed });
    const drift = detectSpecCoverageDrift(root, { base: baseResolved, changedFiles: changed, model, coveredComponents });
    if (drift.length > 0) {
      delta.specCoverageDrift = drift;
      hasAny = true;
    }
  } catch {
    // Advisory only; never fail report on spec-coverage drift check.
  }

  return hasAny ? delta : undefined;
}

/** How many entrances the rules detect in a project and how many of them no spec declares; undefined when nothing is detected or detection fails. */
function entrancesOf(root: string, model: SpecModel): { detected: number; undeclared: number } | undefined {
  try {
    const state = undeclaredOf(root, model);
    return state === undefined ? undefined : { detected: state.detected, undeclared: state.undeclared.length };
  } catch {
    return undefined;
  }
}

function changedRead(files: string[] | string): ChangedRead {
  return typeof files === "string" ? { unread: files } : { files: new Set(files) };
}

/** The pull request's base commit as GitHub Actions recorded it at the event that started the run, fixed even when the base branch moves on while the run is in flight. */
function eventBaseSha(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.GITHUB_EVENT_PATH) return undefined;
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as { pull_request?: { base?: { sha?: string } } };
    const sha = event.pull_request?.base?.sha;
    return sha === undefined || sha === "" ? undefined : sha;
  } catch {
    return undefined;
  }
}

/**
 * ci report --session <id> [--base <commit>]: the Markdown on stdout; exit 1 when Coherence did not finish.
 * Without --base, a pull request's run on GitHub Actions compares against the event's fixed base commit, falling
 * back to the base branch GITHUB_BASE_REF names when the event carries none — the base branch itself can move on
 * while the run is still going, which --base must not follow.
 */
export async function ciReportCommand(argv: string[], io: Io, readGapsOf: GapReader = readGaps, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let session: string | undefined;
  let base: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--session") session = argv[++i];
    else if (arg.startsWith("--session=")) session = arg.slice("--session=".length);
    else if (arg === "--base") base = argv[++i];
    else if (arg.startsWith("--base=")) base = arg.slice("--base=".length);
    else {
      io.err(`ci report: unexpected ${arg}\n${CI_USAGE}`);
      return 64;
    }
  }
  if (session === undefined || session === "") {
    io.err(`ci report: --session names the run's session, as the chokepoint run recorded it\n${CI_USAGE}`);
    return 64;
  }
  if (base === undefined) base = eventBaseSha(env) ?? (env.GITHUB_BASE_REF ? `origin/${env.GITHUB_BASE_REF}` : undefined);
  const report = await buildReport(io.cwd, session, readGapsOf, base);
  io.out(report.markdown.trimEnd());
  for (const line of report.unfinished) io.err(`ci report: ${line}`);
  return report.unfinished.length > 0 ? 1 : 0;
}
