import type {
  Attention,
  Coverage,
  DocumentConcept as Concept,
  DocumentRejectedAlternative as RejectedAlternative,
  DocumentRejectedName as RejectedName,
  DocumentTrustLevel as TrustLevel,
  Fields,
  LexiconDocument as Lexicon,
  Metaphors,
  Overload,
  RecordValue,
  Ruling,
  VocabularyTerm,
} from "../../lexicon/index.ts";
import type { TuningProposal } from "../mirrors/advice.ts";
import type { ScopeMirrorsReading } from "../mirrors/recorded.ts";
/**
 * The model for the Scope reading: the shape of everything the page handles.
 *
 * The model is a layer of indirection between a lexicon file and the render.
 * Fields can be added to a concept, a lexicon, a layer, or the shell without
 * restructuring the code that carries them; every render takes a model value,
 * never a bare string or number pulled out of one. Fields the page does not
 * show still belong here: a concept's record and a lexicon's record keep
 * every key the file said, so nothing is lost between the file and the page.
 *
 * A concept is split three ways. Its vocabulary is what a definition needs:
 * name, definition, status, aliases, rejected alternatives with their because,
 * distinctions, properties, related names, open questions. Its detail is
 * definitional sub-structure. Its provenance is history: who defined it, the
 * owner's words, the metaphor, the evidence. The page shows vocabulary on the
 * card and keeps detail and provenance one click away, each under its own
 * name, so history is never mistaken for definition.
 *
 * State is a concrete value of this shape. The page holds exactly one
 * `ShellState` and derives everything it shows from it.
 */

export type {
  RejectedAlternative,
  RecordValue,
  Fields,
  Concept,
  Metaphors,
  RejectedName,
  TrustLevel,
  Ruling,
  Overload,
  Lexicon,
};

/**
 * One layer of the two-layer lexicon. A layer is either present with its
 * lexicon, or absent with the reason, so absence is a rendered fact rather
 * than a missing element.
 */
export type Layer =
  | { kind: "present"; id: string; title: string; lexicon: Lexicon }
  | { kind: "absent"; id: string; title: string; because: string };

/** A term's evidence may be sampled, but these counts always describe its full reading. */
export interface LexiconEvidenceTerm extends VocabularyTerm {
  contextCount?: number;
  unreviewedContextCount?: number;
}

/** A page projection keeps the authoritative totals and fingerprint, never recasts a sample as a corpus. */
export interface LexiconCoverage extends Coverage {
  terms: LexiconEvidenceTerm[];
  /**
   * The ranked signal the view leads with, computed from the full reading by
   * coverage's own attention rule and cut to its head: the recurring terms
   * that lack a definition, most recurring first, then the senses at risk.
   * `more` says a list was cut, never by how much. Absent only on a full,
   * unprojected reading.
   */
  attention?: Attention & { more: { undefinedTerms: boolean; senses: boolean } };
  /** Absent only on a full, unprojected reading. */
  projection?: {
    byteLimit: number;
    selection: string;
    contexts: number;
    population: { files: number; excluded: number; unreadable: number };
  };
}

/** A copyable full-reading command; quoting keeps corpus text from becoming shell syntax. */
export function lexiconReviewCommand(term: string): string {
  return `coherence lexicon review '${term.replace(/'/g, "'\\''")}' --json`;
}

/**
 * The coverage the warm server has not read yet: its first load carries this
 * in the coverage's place while the reading runs off its loop, and the
 * reading arrives as an update ("reading"); or the reading failed, and why
 * ("failed"). Every reader says which, never a zero.
 */
export interface CoverageUnread {
  kind: "reading" | "failed";
  because: string;
}

/** Whether the state holds no coverage reading yet: one under way, or one that failed. */
export function coverageUnread(coverage: LexiconCoverage | CoverageUnread | undefined): coverage is CoverageUnread {
  return coverage !== undefined && "kind" in coverage;
}

/** The state of the Lexicon view: the layers it reads and the reader's query. */
export interface LexiconViewState {
  coverage?: LexiconCoverage | CoverageUnread;
  layers: Layer[];
  query: string;
}

/** Identity of one view in the Scope shell. Adding a view adds a member here. */
export interface ViewIdentity {
  id: string;
  label: string;
}

/*
 * The spec model, as the page carries it. These shapes mirror what
 * `loadSpecModel` in src/spec returns, minus the machine's absolute root, so
 * the browser bundle reads them without importing the tool's own modules.
 * Every field is the tool's own fact; the views derive the rest.
 */

export type SpecEnforcement =
  | { form: "chokepoint"; protects: string; chokepoint: string; line: number; from?: ChokepointFrom }
  | { form: "totality oracle"; over: string; via: string; line: number };

export interface SpecRefutation {
  broke: string;
  saw: string;
  date: string;
  line: number;
}

export interface SpecCrossing {
  from: string;
  to: string;
  line: number;
}

export type SpecChecklistLine =
  | { shape: string; outcome: "declared"; as: string; line: number }
  | { shape: string; outcome: "dismissed"; reason: string; line: number };

/** The lifecycle state of a bullet and what it lacks, as src/spec derives them: its own types, imported as types, which the bundle strips. */
export type { State as LifecycleState, Lack } from "../../spec/state.ts";
import type { State as LifecycleState, Lack } from "../../spec/state.ts";
import type { HookSaid } from "../../lifecycle/hook-said.ts";
import type { PracticeState } from "../../spec/practices.ts";
import type { Reach } from "../../spec/practice.ts";

export type { Form, Verdict, Grade, Governed, RefutationState, Bypass, RecordedSite, ReferenceForm, ReferenceTarget, RunEntry, RunRecord, SiteClass } from "../../enforcement/record.ts";
import type { ChokepointFrom } from "../../spec/grammar.ts";
import type { Bypass, Form, Grade, RecordedSite, RefutationState, RunEntry, RunRecord, Verdict } from "../../enforcement/record.ts";

/**
 * Reference sites of one entry a page does not carry, counted by what every
 * derivation over sites reads: the component the site is in (null for none),
 * the endpoint, the class and the test mark. Set only by a page's window on a
 * latest chokepoint entry, beside the sites it carries; never written to a run.
 */
export interface SiteTally {
  component: string | null;
  of: RecordedSite["of"];
  class: RecordedSite["class"];
  test: boolean;
  count: number;
}

/** A run entry with the run it came from: the latest verdict for one enforcement. */
export interface LatestEntry extends RunEntry {
  at: string;
  commit: string | null;
  session: string;
  /** On a page: the entry's sites the window left out, counted (see SiteTally). Absent when the page carries every site. */
  sitesLeft?: SiteTally[];
}

export interface SpecInvariant {
  name: string;
  sentence: string;
  line: number;
  enforcements: SpecEnforcement[];
  because: string | undefined;
  crossing: SpecCrossing | undefined;
  /** The entrances it names as covered (an entrances: line), as written; absent when it names none, and it covers no entrance by its crossing alone. */
  entrances?: { names: string[] | "none"; line: number } | undefined;
  refutations: SpecRefutation[];
  kinds: string[] | "none" | undefined;
  checklist: SpecChecklistLine[];
  unfilled: string[];
  /** The folder of the component the bullet lives in. */
  component: string;
  applicable: string[];
  missingShapes: string[];
  state: LifecycleState;
  lacks: Lack[];
  /** Files of a peer repository its test reads where they live (peer: lines); absent when it reads none. */
  peerFiles?: { peer: string; path: string; line: number }[];
  /*
   * No latest, verified, or defects here. Those are the run records read by
   * enforcement and invariant name, and the run records are already in this
   * state; a stored copy beside them is a second truth that can disagree.
   * derive.ts computes them at render: latestOf, verifiedOf, defectsOf.
   */
}

/** Where work enters the system through a component, as its spec declares it. */
export interface SpecEntrance {
  name: string;
  meaning: string;
  handler: string | undefined;
  line: number;
  handlerLine: number;
  /** The trust level it declares it carries in; absent when it declares none, and its trust is derived. */
  trust?: string | undefined;
  trustLine?: number | undefined;
  /** The chokepoint it declares its handler is registered through (a guard: line); absent when it declares none. */
  guard?: string | undefined;
  guardLine?: number | undefined;
  /** Why it needs no control (a control: none — <reason> line); absent when it declares none. */
  noControl?: string | undefined;
  controlLine?: number | undefined;
  component: string;
  /** The file whose top level declares the handler (a module handler: the module itself), as the spec model found it. */
  file: string | undefined;
}

export interface SpecComponent {
  /** Relative to the root, with "." for the root itself. */
  folder: string;
  name: string;
  specPath: string;
  intent: string;
  /** Who owns it, as the spec's owners: line declares; absent when it declares none. */
  owners?: string[] | undefined;
  trustLevels: TrustLevel[] | undefined;
  entrances: SpecEntrance[];
  /** The folders its spec folds into it, relative to its own folder, each with why. */
  folded?: { folder: string; subtree: boolean; reason: string; line: number }[];
  invariants: SpecInvariant[];
  /** The practice file paired with the spec, when there is one; its practices are in the state's practices. */
  practicePath?: string | undefined;
  parent: string | undefined;
  children: string[];
}

export interface SpecProblem {
  file: string;
  line: number;
  message: string;
}

export interface SpecCounts {
  components: number;
  bullets: number;
  invariants: number;
  requirements: number;
  structuralDefects: number;
  lacking: Record<Lack, number>;
  unfilled: number;
  problems: number;
}

/** One rung of the chokepoint grade ladder and who enforces it. */
export interface LadderRung {
  grade: Grade;
  enforcedBy: string;
}

/** The ladder the project's language adapter defines, top rung first. */
export interface Ladder {
  language: string;
  rungs: LadderRung[];
}

export interface SpecData {
  /** The entry component's folder, when a spec is there. */
  entry: string | undefined;
  trustLevels: TrustLevel[];
  components: SpecComponent[];
  problems: SpecProblem[];
  counts: SpecCounts;
  ladder: Ladder;
  /** What the readings say of each language without its code (language-data.ts): the page reads its entrance rules from here. */
  languages?: Record<string, LanguageData>;
}


/** A line of a record file that would not parse, reported and never dropped. */
export interface Damaged {
  file: string;
  line: number;
  reason: string;
}

export interface RunsData {
  /** Oldest first, as the loader orders them. On a page, a bounded window of them (see `omitted`). */
  records: RunRecord[];
  damaged: Damaged[];
  /**
   * How many older run records the page does not embed. The window keeps the
   * latest runs and every run that holds some enforcement's latest entry, so
   * every verdict derived from `records` is the one derived from all of them.
   * Absent when nothing was left out.
   */
  omitted?: number;
  /**
   * For an older run the window keeps only for the latest entries it holds,
   * the verdicts of its other entries, which later runs superseded, as
   * counts, by run id: the run's totals stay true without embedding them.
   */
  superseded?: Record<string, { pass: number; fail: number; notRun: number }>;
}

/** A run entry as a page may carry it: the window can leave some of a latest chokepoint entry's sites out, counted. */
export type PageEntry = RunEntry & { sitesLeft?: SiteTally[] };

/* The journal, as src/journal records it. */

import type { Kind } from "../../journal/kinds.ts";
import type { Outcome, StepResult } from "../../journal/record.ts";

/** The journal's kinds, as its minter's table names them: a kind added there is one every Record<JournalKind, …> here must name. */
export type JournalKind = Kind;

export interface JournalHead {
  id: string;
  kind: JournalKind;
  at: string;
  session: string;
  agent: string;
  work?: string;
  commit: string | null;
  dirty: boolean;
  /** The ids of earlier records, in either store, this record cites; absent when it cites none. */
  cites?: string[];
  /** Words the writing agent attributes to a human (decision, escalation, acknowledgement); not proof a human wrote them. */
  human?: string;
}

export interface JournalStep {
  id: string;
  text: string;
}

export type JournalRecord =
  | (JournalHead & { kind: "decision"; chose: string; over: string[] | "none"; because: string })
  | (JournalHead & { kind: "retraction"; of: string; because: string })
  | (JournalHead & { kind: "conjecture"; observation: string; couldBe: string[]; discriminatedBy: string })
  | (JournalHead & { kind: "resolution"; of: string; because: string; as?: string })
  | (JournalHead & { kind: "dismissal"; of: string; because: string })
  | (JournalHead & { kind: "defect"; what: string; evidence: string; files: string[] })
  | (JournalHead & { kind: "experiment"; expectation: string; context: string[]; actions: JournalStep[]; criteria: JournalStep[] })
  | (JournalHead & { kind: "close"; of: string; results: Record<string, StepResult>; outcome: Outcome })
  | (JournalHead & { kind: "unable"; what: string; because: string })
  | (JournalHead & { kind: "escalation"; what: string; because: string })
  | (JournalHead & { kind: "acknowledgement"; of: string; because: string })
  | (JournalHead & { kind: "enactment"; practice: string; version: string; trigger: string; steps: { text: string; leaves?: string }[]; pitfalls: string[]; results: Record<string, JournalStepOutcome> });

/** What one step of an enacted practice came to. */
export type JournalStepOutcome = { result: "done"; evidence?: string } | { result: "deviated"; because: string } | { result: "skipped"; because: string };

/**
 * One work order as the journal folds it from its records: the order's
 * content, its owner now, its current state, and the records that moved it.
 * The shape is the journal's own; the page never re-derives an order from
 * the raw store.
 */
import type { WorkOrder } from "../../journal/work.ts";
import type { EntranceCandidate } from "../../adapters/entrance-candidates.ts";
import type { ReliefReading } from "../relief/relief.ts";
import type { ReliefLayout } from "./relief/layout.ts";
import type { LanguageData } from "./language-data.ts";
import type { LanguagesRead } from "./languages-read.ts";
export type { WorkOrder };

/** The work orders under .coherence/work, or their absence with the reason. */
export type WorkData =
  | { kind: "present"; orders: WorkOrder[]; damaged: Damaged[] }
  | { kind: "absent"; because: string };

export interface JournalData {
  /** Oldest first, as the loader orders them. On a page, a bounded window of them (see `omitted`). */
  records: JournalRecord[];
  damaged: Damaged[];
  work: WorkData;
  /**
   * How many records the page does not embed. The window keeps the latest
   * records, every open escalation, every record a kept record points at,
   * and (up to a cap) every record a kept record or a work order cites; the
   * whole journal is one `journal` command away. Absent when nothing was
   * left out.
   */
  omitted?: number;
}

/* The reader's state per view: a query and, where the view filters, the filter. */

export interface ComponentsViewState {
  query: string;
  /** The folder of the component whose spec is open. Absent until the reader picks one: the entry component's page. */
  selected?: string;
  /** Which bullets across every component to list instead of one component's page; "" lists none and shows the page. */
  filter?: ComponentsFilter;
  /** The bullets open to their detail, by invariant id; the state keeps them open across a live update's render. */
  open?: string[];
  /** The reliance listing open in its bullet's detail, by its id: a link landed on it or the reader opened it. Absent while every listing is folded. */
  reliance?: string;
}

/** The project-wide lists the Components view filters to. */
export type ComponentsFilter = "" | "failing" | "requirement" | "no-enforcement" | "unrefuted" | "defects";

/**
 * One symbol a component interface carries: declared at the top level of a
 * file in `to`, and referenced from non-test code in `from`, as the language
 * adapter resolved it. A component interface is every such symbol for one
 * ordered pair of components.
 */
export interface InterfaceSymbol {
  from: string;
  to: string;
  symbol: string;
  /** The project-relative file whose top level declares the symbol. */
  file: string;
  /** How many non-test reference sites in `from` resolve to it. */
  sites: number;
  /** Present when the symbol declares a type only (an interface or a type alias): a structural route never follows it. */
  kind?: "type";
}

/** One component interface a handler's static reach uses: a reached declaration in `from` referencing a value declaration in `to`. */
export interface ReachReference {
  from: string;
  to: string;
  symbol: string;
  file: string;
  sites: number;
}

/** An entrance's handler as the language adapter resolved it. */
export interface EntranceResolution {
  component: string;
  name: string;
  /** The project-relative file of the handler's definition, when it resolved. */
  file?: string;
  /** Why it did not resolve, when it did not. */
  reason?: string;
  /** The component interfaces the handler's static reach uses, through value references only; absent from a reading taken before reach was read. */
  reach?: ReachReference[];
  /**
   * The chokepoints the handler passes, as the reading traced them: `wrapper`
   * when the handler's own declaration references the chokepoint and its reach
   * reaches the protected thing (the handler is wrapped by it); `declared` when
   * the entrance's guard: line names it and a reference to the handler at its
   * registration spells it; `reach` when the reach reaches the protected thing
   * further on. Only chokepoints whose protected thing the reach reaches count
   * (a declared guard's is reached through the chokepoint itself). Absent from
   * a reading taken before guards were traced.
   */
  guards?: EntranceGuard[];
  /** Why a declared guard did not count, when it did not: no registration of the handler spells it. */
  guardUnconfirmed?: string;
  /**
   * The chokepoints the handler calls only with the option their bullet's
   * unless: line names passed as true (parseRequest with skipAuth: true),
   * which switches the check off: by invariant, with the option, and never
   * among its guards.
   */
  switchedOff?: (Omit<EntranceGuard, "how"> & { unless: string })[];
}

/** One chokepoint an entrance's handler passes, by its invariant, and how the reading traced it. */
export interface EntranceGuard {
  component: string;
  name: string;
  how: "wrapper" | "declared" | "reach";
}

/**
 * The reading of every component interface, taken through the language
 * adapter when the page was built. `unread` when no instrument was asked (a
 * test, a preview) or none answered; Structure then reads only the references
 * the latest runs recorded and says so. The shape is what a run could record
 * per commit, which is how two states become comparable.
 */
export interface InterfacePartial {
  /** The budget that was spent. */
  limit: "time" | "memory";
  /** The budget, as a reader reads it: "600 s", "12288 MB". */
  budget: string;
  /** The memory the language server held when the memory budget stopped the reading. */
  observed?: string;
  /** How long the reading ran. */
  seconds: number;
  /** Component folders whose declarations were not all read. */
  unread: string[];
}

/** A file whose declarations the language server could not answer for, with its words: the reading read every other file and names this one. */
export interface InterfaceUnanswered {
  file: string;
  component: string;
  reason: string;
}

export type InterfaceReading =
  | {
      kind: "read";
      language: string;
      /**
       * Which of the project's declared languages the reading read, each through its own adapter, and each one it
       * did not read with why. Every reading taken now carries it; absent only from one recorded before.
       */
      languages?: LanguagesRead;
      declarations: number;
      symbols: InterfaceSymbol[];
      entrances: EntranceResolution[];
      /** Non-test source under no component's folder: code no spec owns, shown as its own mass. */
      unowned: { files: number; lines: number };
      /**
       * What the reading was bounded to: the declared components, the files of
       * component code the word index read, the declarations another
       * component's text could reference (the candidates), and every
       * declaration asked, the reach's included. Absent from a reading taken
       * before the reading was bounded.
       */
      bounds?: { components: number; files: number; candidates: number; asked: number };
      /** Reference sites from code outside every declared component (no component, or past the config's bounds), by callee: counted, never drawn. */
      outside?: { sites: number; files: number; into: { component: string; sites: number }[] };
      /** Present when a budget stopped the reading: which budget, its size, and the components whose declarations were not all read. */
      partial?: InterfacePartial;
      /** Present when the language server failed a question about some files: those files, unread, while the rest was read. */
      unanswered?: InterfaceUnanswered[];
      /** The entrances the language's rules detect in the tree, each with its rule and why: what the declared entrances' coverage is measured against. Absent from a reading taken before detection. */
      candidates?: EntranceCandidate[];
      /** Present when the reading was scoped to some entrances' routes rather than read whole: never recorded as the tree's reading. */
      scoped?: ScopedReading;
      /** What the reading did with the language server's kept answers (kept-answers.ts): absent from a reading taken before they were kept. */
      kept?: KeptReport;
    }
  | { kind: "unread"; because: string };

/**
 * What a reading did with the kept answers: how many it reused without
 * asking the server, how many it asked anew, how many files had changed
 * since they were kept and how many answers those changes dropped, and,
 * when nothing kept was used at all, why.
 */
export interface KeptReport {
  reused: number;
  asked: number;
  changed: number;
  dropped: number;
  /** Why nothing kept from an earlier reading was used, when nothing was: every question was asked. */
  whole?: string;
  /** In a reading of several languages that reused some: each language that used nothing kept, with why. */
  unused?: string[];
}

/**
 * What a scoped reading read: the entrances it started from (the named ones
 * and every entrance declared where one of them is, the only ones that can
 * share their routes), the components whose interfaces it read whole (where
 * those entrances are declared and handled, and every component their reach
 * enters), and, into every other component, each caller the word index says
 * could reference it: an interface that may exist, never asked.
 */
export interface ScopedReading {
  entrances: { component: string; name: string }[];
  components: string[];
  maybe: { from: string; to: string }[];
}

/** One proposed crossing added to an ephemeral Structure page, never to the spec model. */
export interface StructurePreview {
  component: string;
  name: string;
  crossing: { from: string; to: string };
  chokepoints?: { chokepoint: string; protects: string }[];
}

/** Structure has no filters: an optional generated-page preview. */
export interface StructureViewState {
  preview: StructurePreview[];
}

export interface RunsViewState {
  query: string;
}

export interface JournalViewState {
  query: string;
  kind: JournalKind | "";
  agent: string;
  session: string;
}

/* Practices, as the spec model and Coherence's kernel hold them. */

/** What fires a practice: a command's words, an edited path's glob with the text the edit adds, a defect class, a git commit revision without closure, or nothing but a deliberate choice. */
export type PracticeTrigger = { kind: "command"; words: string } | { kind: "edit"; glob: string; adding?: string | undefined } | { kind: "defect"; class: string } | { kind: "revise" } | { kind: "explicit" };

/**
 * One practice as the page holds it: the project's own, from a practice file
 * paired with a spec, or a kernel practice Coherence ships, its id led by
 * coherence:. State and enactment count come from the spec model; the
 * enactments themselves are journal records the page already holds.
 */
export interface ScopePractice {
  id: string;
  name: string;
  sentence: string;
  /** The component folder whose practice file holds it. */
  component: string;
  file: string;
  kernel: boolean;
  reach?: Reach | undefined;
  triggers: PracticeTrigger[];
  steps: { n: number; text: string; leaves?: string | undefined }[];
  pitfalls: { text: string; cites: string[] }[];
  learned: string[];
  invariants: string[];
  because?: string | undefined;
  version: string;
  state: PracticeState;
  enactments: number;
}

export interface PracticesData {
  practices: ScopePractice[];
}

export interface PracticesViewState {
  query: string;
}

/** What the Mirrors view shows: the kept mirror reading and any live tuning proposals, or why no reading is present yet. */
export type MirrorsData =
  | { kind: "present"; reading: ScopeMirrorsReading; tuning: TuningProposal[] }
  | { kind: "absent"; because: string };

export type MirrorsSection = "" | "drifted" | "restatements" | "motifs" | "migrations" | "apart";

export interface MirrorsViewState {
  query: string;
  section: MirrorsSection;
}

/** The whole state of the Scope shell. The page is a function of this value. */
export interface ShellState {
  project: string;
  views: ViewIdentity[];
  activeView: string;
  lexicon: LexiconViewState;
  spec: SpecData;
  runs: RunsData;
  journal: JournalData;
  /** The mirror reading kept for Scope (restatements, migration arrows, side-effect motifs) and live tuning proposals. */
  mirrors?: MirrorsData;
  mirrorsView?: MirrorsViewState;
  /** Every component interface, as the language adapter resolved the references when the page was built. */
  componentInterfaces: InterfaceReading;
  /** What the Structure view draws that the rest of the state does not hold: files, districts and landings (relief.ts). Absent from a page built before it. */
  relief?: ReliefReading;
  /** Where the relief's components stood when the server last laid them out (relief/layout-store.ts): the page settles from it. Absent where nothing laid it out. */
  reliefLayout?: ReliefLayout;
  /** How Coherence works, read from the installed package's docs/how-coherence-works.md (how-it-works.ts): absent from a page built before it was read. */
  howItWorks?: HowItWorks;
  /** What the hooks last said, by event, newest first (lifecycle/hook-said.ts): Home shows each moment's under its tab. */
  hookSaid?: Record<string, HookSaid[]>;
  components: ComponentsViewState;
  structure: StructureViewState;
  /** Every practice a session here may enact: the project's own and the kernel practices. */
  practices: PracticesData;
  practicesView: PracticesViewState;
  runsView: RunsViewState;
  journalView: JournalViewState;
  /** How the page holds its state: set by the page, never by the builder, so no snapshot or first load carries it. */
  connection?: ConnectionState;
}

/**
 * Where the page's state comes from and whether it is following the stores:
 * a snapshot file never updates; a live page is connecting, live, or
 * disconnected from its warm server and retrying.
 */
export interface ConnectionState {
  mode: "snapshot" | "live";
  status: "connecting" | "live" | "disconnected";
  /** The version of the snapshot the server last sent, so a reconnect is sent a new one only when it changed. */
  version?: string;
  /** Reconnection attempts since the connection was lost. */
  attempt?: number;
  /** Why the last connection ended, in words. */
  reason?: string;
  /** Where the next page of history starts, per store: the cursor below which records may not be loaded yet. */
  history?: { journal?: string; runs?: string };
}

/** How Coherence works as Home shows it: the five moments of a session, read from the package's docs/how-coherence-works.md, or why it could not be. */
export type HowItWorks =
  | { kind: "read"; title: string; lead: string; moments: { tab: string; events: string[]; plain: string; details: string[] }[] }
  | { kind: "unread"; because: string };
