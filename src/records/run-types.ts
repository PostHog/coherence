/**
 * Pure run-record shapes, line parsing, and derived verdict views (zero
 * `node:*` imports, browser-safe).
 */

import type { Verdict } from "../core/pure.ts";
import { isDeferredEntry } from "./deferred.ts";

export type { Verdict };

/** Latest status verdict for a declared enforcement: a recorded run verdict, or `"unverified"` before any run checks it. */
export type EnforcementVerdict = Verdict | "unverified";

/** What a run read of one peer file: the commit the checkout stood at, whether its tree was dirty, and the file's git blob id. */
export interface PeerReading {
  peer: string;
  path: string;
  repository: string;
  commit: string | undefined;
  dirty: boolean;
  blob: string;
}

export type Form = "chokepoint" | "totality oracle";

/**
 * The chokepoint grade. The choked rungs are adapter-defined and strongest
 * first: closure-choked (the interpreter: the thing is never a module
 * attribute), visibility-choked (the compiler: not exported), checker-choked
 * (a checker the project runs refuses private usage or a forbidden import),
 * reference-choked (Coherence's own check: no bypass among resolved
 * references), convention (a naming or export-list convention alone, enforced
 * by nobody). Below them: broken, and not chokeable.
 */
export type Grade = "closure-choked" | "visibility-choked" | "checker-choked" | "reference-choked" | "convention" | "broken" | "not chokeable";

/**
 * How the refutation was witnessed. `automatic`: the check's own
 * classification called every synthetic site the adapter staged a bypass.
 * `refused by the language`: the rung's enforcer is the compiler or the
 * interpreter, and it refused the synthetic outside reference; the diagnostic
 * is the proof and Coherence's own check never has to be made to fire
 * (ruling rs-e93ecdd6). `refused by the checker`: the rung's enforcer is a
 * checker that draws a module boundary (tach), and it refused a synthetic
 * outside import staged in a throwaway copy of the project; its error is the
 * proof, since the module's own code is free to use the thing and a staged
 * site there would prove nothing. `witnessed`: a refutation record for a bullet's
 * totality oracle, with a later run that found the same enforcement
 * passing. `missing`: none of these.
 */
export type RefutationState = "automatic" | "refused by the language" | "refused by the checker" | "witnessed" | "missing";

export interface Bypass {
  file: string;
  line: number;
  /** The referencing symbol, or "module top level". */
  symbol: string;
  /** The checker that refuses this import, with its error, when one does (tach). */
  checker?: string;
  /** Why the instrument could not tell whether this site reaches the protected thing, when it could not: a gap that keeps the chokepoint from passing. */
  unread?: string;
}

/** Which endpoint of a chokepoint pair a recorded reference belongs to. */
export type ReferenceTarget = "protected" | "chokepoint";

/**
 * Classification of one reference site. Protected references partition into
 * `inside`, `test`, `exempt`, or `bypass`. External references to the chokepoint
 * are `chokepoint-reference` (reliance evidence, carrying orthogonal `test` and
 * import or re-export form when the adapter supplied one). `exempt` is a
 * protected reference from where the bullet's from: line says the chokepoint
 * does not govern (the component's own code, or a named folder): reported,
 * never a bypass, and never dropped.
 */
export type SiteClass = "inside" | "chokepoint-reference" | "test" | "exempt" | "bypass";

/**
 * Which references a chokepoint check governed: the from: value as written,
 * who said it (the bullet's own from: line, the config's chokepointFrom, or
 * the default, anywhere), and the folder whose references it exempted.
 */
export interface Governed {
  value: string;
  by: "bullet" | "config" | "default";
  /** The project-relative folder whose references the chokepoint does not govern; absent for anywhere. */
  exempt?: string;
}

/** The syntactic forms the adapter can establish at a reference site. */
export type ReferenceForm = "import" | "re-export";

/** The durable, editor-facing part of one classified reference. */
export interface RecordedSite {
  file: string;
  line: number;
  /** The referencing symbol, or "module top level". */
  symbol: string;
  class: SiteClass;
  of: ReferenceTarget;
  /** Orthogonal to class: whether this site is under a configured test path. */
  test: boolean;
  /** Orthogonal syntax evidence, when the adapter can establish it. */
  form?: ReferenceForm;
}

/** A run entry's sites, written once per run file: their content's hash and the run, in the same file, whose line holds them in full. */
export interface SitesRef {
  hash: string;
  at: string;
}

export interface RunEntry {
  component: string;
  name: string;
  form: Form;
  verdict: Verdict;
  /** Chokepoint form only. */
  grade?: Grade;
  /** Chokepoint form only: who refuses a bypass at the graded rung (the compiler, the interpreter, a checker, Coherence's check, nobody). */
  enforcer?: string;
  /** Chokepoint form only: which references the check governed. Absent on a record from before from: lines, which governed anywhere. */
  from?: Governed;
  /** Totality oracle form only: whether the test ran in the one batched invocation or in its own. */
  mode?: "batched" | "one-at-a-time";
  refutation: RefutationState;
  bypasses: Bypass[];
  /**
   * Chokepoint form only. Present only when both reference queries completed.
   * Absence is unavailable or legacy evidence, never a confirmed empty set.
   */
  sites?: RecordedSite[];
  /**
   * Chokepoint form only, as written: in `sites`' place when they are exactly
   * the enforcement's previous recorded sites, the hash of their content and
   * the run that holds them in full. loadRuns resolves it back into `sites`,
   * so no reader ever sees it.
   */
  sitesRef?: SitesRef;
  /**
   * Set by loadRuns, in `sites`' place, when a sitesRef names sites no
   * record holds: why. The sites are unknown, never an empty list.
   */
  sitesUnresolved?: string;
  testReferences: number;
  /** Files the check touched: definitions and every reference site; the edit hook reads them. */
  files: string[];
  /** Milliseconds this entry took. */
  latency: number;
  /** Totality oracle form only: milliseconds its tests ran, as the runner measured them, apart from the invocation around them. */
  testMs?: number;
  /** One line: why the verdict is what it is. */
  reason: string;
  /**
   * A multi-language project only: the language whose server graded a chokepoint, or whose test setup ran a
   * totality oracle's test. Absent in a single-language project, where the record's instrument says it.
   */
  language?: string;
  /**
   * The bullet's lifecycle state as this run left it, with this entry's verdict and refutation read in. The
   * invariant floor (src/spec/floor.ts) reads it: a bullet graded an invariant is not demoted silently. Absent
   * on a record from before it was kept.
   */
  state?: "requirement" | "invariant" | "structural defect";
  /** What this form of the bullet enforces through: its via: test titles, or its chokepoints. The floor recognizes a rename by it. */
  enforces?: string[];
  /** Set on an edit's check, which derives no state (run.ts, grade: false): the invariant floor does not count the entry. */
  ungraded?: true;
  /** Set when an edit or stop hook deferred this check while a warm language server was loading; kept so unchecked edits are never silent without demoting the invariant. */
  deferred?: true;
  /** The plugins that answered (src/plugins): a chokepoint graded through a plugin's adapter, or a via a plugin proved; absent when the core answered alone. */
  plugins?: { name: string; version: string }[];
  /** Totality oracle form, a via a plugin proved: what kind of evidence its pass is, as the plugin's manifest labels the form. */
  evidence?: string;
  /** Totality oracle form, a bullet with peer: lines: what the test read of each other repository (src/records/peers.ts), so the verdict names the version of the other side it held against. */
  peers?: PeerReading[];
}

export interface RunRecord {
  at: string;
  session: string;
  agent: string;
  /** The work order the run binds to, when the session owns exactly one active order or named one. */
  work?: string;
  /** How the work order was bound: by flag, inferred, or why none. */
  binding?: string;
  commit: string | null;
  dirty: boolean;
  /** Which instrument answered and whether it was already warm. */
  instrument: {
    /** The language whose server answered; several joined with `+` when a multi-language run asked more than one. */
    language: string;
    server: "cold" | "warm" | "none";
    /** When more than one language's server answered: each, with how it was reached. */
    languages?: { language: string; server: "cold" | "warm" | "none" }[];
  };
  latency: number;
  /** The machine's one-minute load average and core count as the run started, so a slower test on a busy machine is read against its load. */
  load?: { average: number; cores: number };
  /** The one batched test invocation's milliseconds. */
  batch?: { ms: number };
  /**
   * True when the run checked the whole spec: no --invariant and no --form
   * filter, from the project's own spec model; what moves the invariant
   * floor for every bullet at once. Absent on a scoped run, an edit's check,
   * a per-test confirmation, and a run recorded before this was written.
   */
  full?: true;
  invariants: RunEntry[];
}

/**
 * One refutation: the detector was made to go red on purpose, and this is what
 * was broken and what it said. Appended by `refute` while the break is staged,
 * never by a run.
 */
export interface RefutationRecord {
  kind: "refutation";
  at: string;
  session: string;
  agent: string;
  /** The bullet: the component's folder and the invariant's name. */
  component: string;
  name: string;
  form: Form;
  /** Totality oracle form: the via: detector title that went red; absent on records written before detector binding. */
  via?: string;
  /** What the agent changed to break the invariant, in its own words. */
  broke: string;
  /** The verdict the enforcement gave with the break staged. A refutation is only ever recorded on a fail. */
  verdict: "fail";
  /** The detector's own line: why it went red. */
  reason: string;
  commit: string | null;
  dirty: boolean;
}

export interface Latest extends RunEntry {
  at: string;
  commit: string | null;
  session: string;
}

export interface LoadedRuns {
  records: RunRecord[];
  /** The refutation records in the same files, oldest first. */
  refutations: RefutationRecord[];
  damaged: { file: string; line: number; reason: string }[];
}

/** One run-file line: a run, a refutation, or why it is neither. */
export function parseLine(line: string): RunRecord | RefutationRecord | string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    return `not JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not a run object";
  const record = value as Record<string, unknown>;
  for (const field of ["at", "session", "agent"]) if (typeof record[field] !== "string") return `missing ${field}`;
  if (Number.isNaN(Date.parse(record["at"] as string))) return `unreadable time "${String(record["at"])}"`;
  if (record["kind"] === "refutation") {
    for (const field of ["component", "name", "form", "broke", "reason"]) if (typeof record[field] !== "string") return `refutation missing ${field}`;
    if (record["via"] !== undefined && typeof record["via"] !== "string") return "refutation via must be a string";
    if (record["verdict"] !== "fail") return "a refutation is only ever recorded on a failing verdict";
    return value as RefutationRecord;
  }
  if (record["kind"] !== undefined) return `unknown record kind "${String(record["kind"])}"`;
  if (!Array.isArray(record["invariants"])) return "missing invariants";
  return value as RunRecord;
}

/**
 * The enforcements whose refutation is witnessed by the record: a refutation
 * exists for the bullet and some run at or after it found the same enforcement
 * passing. When a refutation names its detector (`via`), only a passing run
 * that ran that detector restores it; when `currentEnforces` names the bullet's
 * current detectors, every current detector must be covered so swapping `via:`
 * to a different test never inherits an earlier refutation.
 */
export function witnessedRefutations(
  runs: readonly RunRecord[],
  refutations: readonly RefutationRecord[],
  currentEnforces?: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const witnessed = new Set<string>();
  const byKey = new Map<string, RefutationRecord[]>();
  for (const refutation of refutations) {
    const key = entryKey(refutation.component, refutation.name, refutation.form);
    const list = byKey.get(key) ?? [];
    list.push(refutation);
    byKey.set(key, list);
  }
  for (const [key, list] of byKey) {
    const restoredPasses = (refutation: RefutationRecord): RunEntry[] => {
      const out: RunEntry[] = [];
      for (const run of runs) {
        if (run.at < refutation.at) continue;
        for (const e of run.invariants) {
          if (e.component !== refutation.component || e.name !== refutation.name || e.form !== refutation.form || e.verdict !== "pass") continue;
          if (refutation.via !== undefined && e.enforces !== undefined && !e.enforces.includes(refutation.via)) continue;
          out.push(e);
        }
      }
      return out;
    };
    const expected = currentEnforces?.get(key);
    if (expected === undefined || expected.length === 0) {
      if (list.some((r) => restoredPasses(r).length > 0)) witnessed.add(key);
      continue;
    }
    const covered = expected.every((via) =>
      list.some((r) => {
        if (r.via !== undefined && r.via !== via) return false;
        return restoredPasses(r).length > 0;
      }),
    );
    if (covered) witnessed.add(key);
  }
  return witnessed;
}

/** NUL byte separating `(component, name, form)` in run-entry map keys. Always spelled as `\0`, never as a raw control byte. */
export const ENTRY_KEY_SEPARATOR = "\0";

export function entryKey(component: string, name: string, form: string): string {
  return `${component}${ENTRY_KEY_SEPARATOR}${name}${ENTRY_KEY_SEPARATOR}${form}`;
}

/** Human-readable formatting of an `entryKey` (`component / name / form`), for JSON status envelopes. */
export function formatEntryKey(key: string): string {
  return key.split(ENTRY_KEY_SEPARATOR).join(" / ");
}

/** The latest entry per enforcement across every run, keyed by component, name, and form. */
export function latestByEnforcement(runs: readonly RunRecord[]): Map<string, Latest> {
  const latest = new Map<string, Latest>();
  for (const run of runs) {
    for (const entry of run.invariants) {
      if (isDeferredEntry(entry)) continue;
      latest.set(entryKey(entry.component, entry.name, entry.form), { ...entry, at: run.at, commit: run.commit, session: run.session });
    }
  }
  return latest;
}

/** An enforcement whose latest run entry was deferred while a language server was loading, with no non-deferred check since. */
export interface PendingDeferredCheck {
  component: string;
  name: string;
  form: Form;
  at: string;
  files: string[];
  reason: string;
}

/**
 * Enforcements with a deferred edit/stop check that no later real run (stop
 * drain or CLI run) has replaced yet. Advisory: keeps abandoned deferred edits
 * visible without demoting previously witnessed invariants.
 */
export function pendingDeferredChecks(runs: readonly RunRecord[]): PendingDeferredCheck[] {
  const pending = new Map<string, PendingDeferredCheck>();
  for (const run of runs) {
    for (const entry of run.invariants) {
      const key = entryKey(entry.component, entry.name, entry.form);
      if (isDeferredEntry(entry)) {
        const prev = pending.get(key);
        const files = [...new Set([...(prev?.files ?? []), ...entry.files])].sort();
        pending.set(key, { component: entry.component, name: entry.name, form: entry.form, at: prev?.at ?? run.at, files, reason: entry.reason });
      } else {
        pending.delete(key);
      }
    }
  }
  return [...pending.values()];
}

/** The latest entries for one invariant: its chokepoint pass and its totality oracle pass, either absent. */
export interface LatestFor {
  chokepoint: Latest | undefined;
  totality: Latest | undefined;
}

export function latestFor(latest: ReadonlyMap<string, Latest>, component: string, name: string): LatestFor {
  return {
    chokepoint: latest.get(entryKey(component, name, "chokepoint")),
    totality: latest.get(entryKey(component, name, "totality oracle")),
  };
}
