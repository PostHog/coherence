/**
 * Pure language-adapter, declared-language, and entrance-syntax types shared
 * across Layer 1 (`plugins`, `adapters`, `records`) and higher layers without
 * creating a cycle between `src/adapters` and `src/plugins`.
 *
 * Zero `node:*` imports so `src/core/pure.ts` stays browser-safe.
 */

/** A position as the protocol counts it: zero-based line and character. */
export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

/** The three forms a spec value may take before it is resolved. */
export type NameForm =
  | { form: "symbol"; name: string; fileHint: string | undefined }
  | { form: "module"; path: string }
  | { form: "prose"; text: string };

export interface Definition {
  /** As the spec wrote it. */
  name: string;
  kind: "symbol" | "module";
  /** Relative to the project root, with forward slashes. */
  file: string;
  /** The whole declaration (a module: the whole file). */
  range: Range;
  /** The name itself, where a references query starts (a module: the first export's name, if any). */
  selection: Position;
}

/**
 * The syntactic form of a reference site, where the language gives the site a
 * form the check must read (ruling d-7abd1ba8):
 *
 *   import      a plain import specifier, type-only and namespace imports
 *               included: how a module reaches the thing, not a place the
 *               thing is used. Inside, but only in the chokepoint's own module.
 *   re-export   an export-from specifier or a wildcard re-export: it widens
 *               the thing's reach with no call at all, so it is a bypass
 *               wherever it stands, the chokepoint's own module included.
 *
 * Every other site has no form and is classified by range alone.
 */
export type SiteForm = "import" | "re-export";

export interface ReferenceSite {
  file: string;
  /** One-based, as an editor shows it. */
  line: number;
  /** Zero-based, as the protocol counts it. */
  character: number;
  /** The innermost named symbol enclosing the site, as `outer.inner`, or undefined at module top level. */
  symbol: string | undefined;
  /** The syntactic form the adapter read at the site, when the site has one. */
  form?: SiteForm;
  /**
   * Set when the adapter read the site as test code that its path alone does
   * not show: a test module inside a source file, as Rust's `#[cfg(test)]`
   * keeps one. The check classes it a test reference wherever it stands, the
   * chokepoint's own file included.
   */
  test?: true;
  /**
   * Set when the adapter cannot tell whether the site reaches the thing: a
   * use it does not read through (a value passed on, a name by string), said
   * in why. The check classes it as any other site, so one outside the
   * chokepoint keeps it from passing, and names it as not read through
   * rather than as a reference it read.
   */
  unread?: string;
}

export interface Visibility {
  /** Whether the language itself refuses a reference from outside the module. */
  enforced: boolean;
  /** Whether the thing is reachable from outside its module (TypeScript: exported). */
  visible: boolean;
  /** What the adapter read to decide, for the report. */
  evidence: string;
  /**
   * The rung a clean chokepoint earns on this evidence, with who enforces it,
   * when the adapter's ladder decides by more than exportedness (Python).
   * Absent, the check applies the two-rung rule: visibility-choked when the
   * language enforces visibility and the thing is not visible, else
   * reference-choked.
   */
  rung?: Rung;
  /**
   * A module boundary a checker the project runs draws around the protected
   * thing (tach): the module's own code is free to use it, and the imports
   * the checker refused are bypasses. Present only with the checker-choked
   * rung it earns.
   */
  boundary?: CheckerBoundary;
}

/** A checker's module boundary, as plain data so it crosses the warm server's socket. */
export interface CheckerBoundary {
  /** The checker, as the rung's enforcer names it. */
  checker: string;
  /** The checker's name for the module. */
  module: string;
  /** The module's code, project-relative: a folder ending "/" or a file. */
  owns: string[];
  /** Modules nested inside it that the checker treats as others, in the same form. */
  except: string[];
  /** The imports the checker refused that reach the protected thing, project-relative. */
  violations: { file: string; line: number; symbol: string | undefined; message: string }[];
  /** What the checker looked at for the violations: the whole tree, or the files an edit wrote. */
  scope: string;
}

/**
 * Who enforces the reference-choked rung, by name: Coherence's own check, which
 * every adapter that earns the rung names in the same words, and every bundled
 * manifest's ladder too (held to this by a test).
 */
export const COHERENCE_ENFORCER = "Coherence's check at the edit and in CI";

/** One rung of a ladder: the grade, who enforces it, and the fact that earns it. */
export interface Rung {
  grade: ChokedGrade;
  /** Who refuses a bypass at this rung: the compiler, the interpreter, a checker the project runs, Coherence's own check, or nobody. */
  enforcer: string;
  /** The fact the adapter verified, or the meaning of the rung when listed on a ladder. */
  fact: string;
}

/** The grades a clean chokepoint can earn, strongest first. */
export type ChokedGrade = "closure-choked" | "visibility-choked" | "checker-choked" | "reference-choked" | "convention";

/** One synthetic site the refutation staged, and the site the instrument reported for it. */
export interface StagedSite {
  /** What was staged, in one phrase: "a use of X in <file> outside <chokepoint>". */
  what: string;
  /** The site as the instrument reported it, absent when the instrument did not report it. */
  site?: ReferenceSite;
}

export interface Refutation {
  /** Whether every staged site appeared among the references. */
  seen: boolean;
  /**
   * The synthetic sites the adapter staged, in the order it staged them. The
   * adapter never decides whether one lies outside the chokepoint: the check
   * classifies each with the same function it classifies every other site, and
   * a staged site the check would not call a bypass makes the refutation
   * vacuous (ruling d-7abd1ba8: a use in the chokepoint's own module outside
   * its range, and a re-export, must both be bypasses).
   */
  staged: StagedSite[];
  /**
   * Ruling rs-e93ecdd6: the language itself refused the synthetic outside
   * reference, and this is the diagnostic it gave. For the rung whose enforcer
   * is the compiler or the interpreter, that refusal is the refutation.
   */
  refused?: string;
  /** What was done and what was seen, in one line. */
  account: string;
}

/** The rungs the adapter's language can reach, with the reason for the top. */
export interface Ladder {
  /** The rung a clean chokepoint earns when the protected thing is not visible outside its module. */
  top: "visibility-choked" | "reference-choked";
  /** Why the top rung is what it is, in one sentence. */
  because: string;
  /** Every rung the adapter can grade, strongest first, each naming its enforcer. */
  rungs: readonly Rung[];
  /** The rung a chokepoint stands on when the instrument could not see the synthetic reference, so Coherence's own check enforces nothing; absent keeps the earned grade with the verdict not run. */
  whenVacuous?: ChokedGrade;
}

/** Who asks for a refutation: the check at an edit, or a run (a full or scoped run, refute, plugin check). */
export type Occasion = "edit" | "run";

export interface LanguageAdapter {
  readonly language: string;
  readonly ladder: Ladder;
  /** Whether the instrument is up; a reason when it is not. */
  ready(): Promise<{ ok: true } | { ok: false; reason: string }>;
  resolve(name: string, hint: ResolveHint): Promise<Resolved>;
  references(definition: Definition): Promise<ReferenceSite[]>;
  /** The chokepoint is passed so a ladder whose top rung depends on where the thing is defined can decide. */
  visibility(definition: Definition, chokepoint?: Definition): Promise<Visibility>;
  testFilter(via: string): string;
  /**
   * Open an unsaved document outside `outsideOf` that references `protected`, ask for references, report the site the instrument named, close.
   * With `exempt`, the folder whose references the chokepoint does not govern, the same-module site is not staged where the folder holds
   * the chokepoint, and a use from an unsaved document outside the folder is staged instead, so the classifier's exemption is put to the test.
   * `occasion` says who asks: "edit" for the check at an edit, inside the hook's latency budget, "run" for a run, a refutation or plugin
   * check; an adapter may take a cheaper honest path at an edit (a warm scratch copy, an index kept between edits), never a guess.
   */
  refute(protectedThing: Definition, outsideOf: Definition | undefined, exempt?: string, occasion?: Occasion): Promise<Refutation>;
  /**
   * Drop what is cached about file contents and make the instrument see the current disk text of every
   * document it may have open and of the named files, resolving only once the instrument has acknowledged
   * the text; the edit hook calls it before re-checking.
   */
  forget(files?: readonly string[]): Promise<void>;
  close(): Promise<void>;
  /** The language server's process id while it runs, so a reading can bound that server's memory; absent where the adapter cannot say. */
  serverPid?(): number | undefined;
  /** The language server that answers, where the adapter can drive more than one (TypeScript: tsgo, or tsserver as its fallback). */
  readonly engine?: string | undefined;
  /**
   * The symbols the language server says a file declares at its top level,
   * each with its one-based line and LSP symbol kind: the independent account
   * the text readings are calibrated against (plugin check's server agrees
   * duty, coherence plugin calibrate). Absent where the adapter cannot ask.
   */
  topLevelSymbols?(file: string): Promise<ServerSymbol[]>;
}

/** A symbol as the language server reports it: its name, the one-based line its name stands on, and its LSP SymbolKind. */
export interface ServerSymbol {
  name: string;
  line: number;
  kind: number;
}

/**
 * How an adapter may be narrowed for a reading that needs only part of the
 * project: the folders (by name, or by project-relative path) its server
 * leaves out of its workspace. Only the component interface reading asks
 * for it; a chokepoint check never does, since a bypass can sit anywhere.
 */
export interface AdapterBounds {
  exclude: readonly string[];
  /** The language server's JavaScript heap ceiling in megabytes, for a server whose default heap is too small for the project. */
  heapMB?: number;
}

export interface ResolveHint {
  /** The component folder, relative to the root: a definition under it is preferred when several match. */
  component: string;
  /** Folders whose files are tests; a definition there is never chosen while another exists. */
  testFolders: readonly string[];
}

export type Resolved =
  | { ok: true; definition: Definition }
  | { ok: false; reason: string; candidates?: string[] };

/** One language the config declares. */
export interface DeclaredLanguage {
  /** Its name, as the config's `language` and a test setup's `language` name it; never a built-in's. */
  name: string;
  /** The file extensions it owns, each with its dot (".swift"); no built-in owns one. */
  extensions: string[];
  /** The language server's argv, speaking the protocol over stdio; a relative program path is the project's. */
  server: string[];
  /** How a `via` becomes the test runner's filter: `{name}` is the via. */
  testFilter?: string;
  /** The unsaved document a refutation stages: it must reference the protected thing (see REFUTE_PLACEHOLDERS). */
  refute?: string;
}

/** One entrance the reading detected in the tree. */
export interface EntranceCandidate {
  /** The project-relative file where it was detected. */
  file: string;
  /** One-based. */
  line: number;
  /**
   * The name a declared entrance's handler would give it: the exported
   * symbol, the registered handler's name, or "" when the file itself is the
   * entrance (a script, a package bin).
   */
  symbol: string;
  /** The rule that detected it, one of the language plugin's entrance rules (its manifest's entrances). */
  rule: string;
  /** The name a declared entrance would take, when the plugin knows a better one than its symbol gives: a Rust binary by its target's name. */
  name?: string;
  /** Why, in words a reader can check against the file. */
  why: string;
  /** Set when the symbol is registered here and declared elsewhere (a route table, a URL pattern): a handler naming it resolves to another file. */
  registered?: true;
  /** The declared entrances' handlers and guards its own statement calls or is decorated with, when any. */
  through?: string[];
}

/**
 * What entrance detection knows of one language, each language's in its
 * plugin's module (the `entrances` slot of its manifest's syntax): its rules,
 * and the syntax the shared scans below read by. A language whose plugin
 * fills no such slot detects nothing, never reads as another language.
 */
export interface EntranceSyntax {
  /** Set when the reading detects none of the language's entrances yet (Rust): detection answers none for it, package.json's included. */
  undetected?: true;
  /** Whether a project file is code the language's rules read. */
  isCode(file: string): boolean;
  /** Where a definition that starts at `start` reaches its own line: past a Python definition's decorators, the start itself elsewhere. */
  definitionAt(lines: readonly string[], start: number): number;
  /** Whether a line at or left of a statement's indentation still goes on with it: a TypeScript line that closes a bracket or continues a chain. */
  continues(text: string): boolean;
  /** Whether the file imports or declares the name, so a call to it is a call to that symbol and not a namesake. */
  binds(text: string, name: string): boolean;
  /** Whether a decorator naming a wrapper passes through it, as a call does. */
  decorates: boolean;
  /** The entrances the language's rules detect in one code file. */
  candidates(file: string, text: string, wrappers: readonly string[]): EntranceCandidate[];
  /** The entrances the language's own manifests name (pyproject's console scripts, Cargo's [[bin]] targets), besides package.json's; `files` lists the project's files inside the bounds, for a language whose manifests lie through the tree. */
  manifestCandidates(read: (file: string) => string | undefined, exists: (file: string) => boolean, files: readonly string[]): EntranceCandidate[];
  /** The entrance a code file (one isCode accepts) directly under scripts/ or bin/ (`folder`) is, or undefined when the language does not run it as a script. */
  script(file: string, folder: string, read: (file: string) => string | undefined, imported: ReadonlySet<string>): EntranceCandidate | undefined;
  /** Which code files some other one imports: only TypeScript's scripts are told apart by it. */
  importedAmong(code: readonly string[], read: (file: string) => string | undefined): ReadonlySet<string>;
}
