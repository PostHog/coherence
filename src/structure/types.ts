/**
 * Headless structure reading types: component interfaces, entrance resolution,
 * static reach, guards, kept-answer reports, and scoped readings.
 *
 * Pure type-only module: zero runtime code and zero `node:*` imports, so both
 * the headless Node engine (`src/structure/index.ts`) and browser-bundled Scope
 * views (`src/readings/scope/model.ts`) share one source of truth.
 */

import type { EntranceCandidate } from "../adapters/entrance-candidates.ts";
import type { LanguagesRead } from "../plugins/languages-read.ts";

/** Minimal component-and-entrances shape accepted by pure entrance coverage derivations. */
export interface EntranceComponentSpec {
  readonly folder: string;
  readonly entrances: readonly {
    readonly name: string;
    readonly handler: string | undefined;
    readonly file: string | undefined;
  }[];
}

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

/** One chokepoint an entrance's handler passes, by its invariant, and how the reading traced it. */
export interface EntranceGuard {
  component: string;
  name: string;
  how: "wrapper" | "declared" | "reach";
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
