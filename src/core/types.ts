/**
 * Pure shared cross-layer data types (types only, zero runtime code, zero
 * `node:*` imports): kept in Layer 0 so substrate (`src/plugins/`) and engines
 * (`economy`, `enforcement`, `observation`, `scaffold`) share one definition
 * without upward layer imports.
 */

/**
 * Where a specifier leads: one project-relative file, or a module of several
 * (a Go package, a SwiftPM target), its folder and every file of it,
 * project-relative. A plugin says which; which of a module's files an import
 * reaches is the core's to say, the same for every language (importsOf).
 */
export type ImportTarget = string | { module: string; files: string[] };

/**
 * What the scan reads of one language's source, derived from one parse through
 * its plugin's parser (languages.ts parsedOf): a language whose plugin names no
 * parser declares nothing, imports nothing and resolves no specifier here,
 * never reads as another language.
 */
export interface SourceSyntax {
  /** resolveModule for the language: the file a specifier names, or the module of several files it names (a Go package, a SwiftPM target). */
  resolveModule(root: string, from: string, specifier: string, vanished: ReadonlySet<string>): ImportTarget | undefined;
  /** Hands `add` each name the text imports with the specifier it comes from: undefined for a whole-module import. */
  importsOf(text: string, add: (name: string | undefined, specifier: string) => void): void;
}

/** What an enforcement check or plugin verifier answers. */
export type Verdict = "pass" | "fail" | "not run";

/** The result of a totality oracle or plugin verifier check. */
export interface TotalityResult {
  verdict: Verdict;
  reason: string;
  /** The command as run, for the report. */
  command: string | undefined;
  /** The last lines of output, for a failure. */
  tail: string;
  /** How many reported tests mapped to this via, when the runner reported per test: 0 says no test of that name ran. */
  matched?: number;
  /** Milliseconds the tests under this via ran, as the runner measured them; absent when the report carried no duration for one of them. */
  testMs?: number;
  /** The detector did not finish inside its time: the reason says how long it had, and nothing it did counts. */
  unfinished?: true;
}

/** A literal's members as the mirror alarm reads them: an array's strings (a tuple by its first), an object's keys; what it cannot read, as written. */
export interface Literal {
  /** The line of the declaration, 1-based. */
  line: number;
  kind: "array" | "object";
  members: string[];
  unread: string[];
}

/**
 * What a declaration's keyword says can execute: `type` (a type or an
 * interface: nothing, ever), `value` (a literal, an enum), `body` (a
 * function, a class, an arrow a constant holds), or `unknown` (a constant
 * whose value may hold a function; treated as able to execute).
 */
export type Declares = "type" | "value" | "body" | "unknown";

/** One exposed path a boundary declaration tool names. */
export interface Exposure {
  /** The pattern as the source writes it. */
  pattern: string;
  /** The pattern read as a dotted path below the module, or undefined when it is a pattern no path names. */
  path: string | undefined;
  /** The chokepoint value: a package folder, a module file, or a symbol in its file; undefined when not on disk. */
  chokepoint: string | undefined;
}

/** One boundary a source declares, in the source's terms resolved against the tree. */
export interface BoundaryModule {
  /** The module as the source names it (tach: the dotted path). */
  id: string;
  /** Where it was declared, for the intent and the notes. */
  declaredAt: string;
  /** The component folder, relative to the project root, "/" separated; undefined when it lies outside the project. */
  folder: string | undefined;
  /** Whether that folder exists on disk. */
  exists: boolean;
  /** The modules it may import; undefined when the source leaves it unconstrained. */
  dependsOn: string[] | undefined;
  /** What outside code may import, each as written and as a chokepoint where one can be named. */
  exposes: Exposure[] | undefined;
  owners: { name: string | undefined; owners: string[]; file: string } | undefined;
  /** What the source declares that the spec grammar has no slot for. */
  notes: string[];
}

/**
 * A tool whose declaration file a draft reads, as the language plugin that
 * knows the tool supplies it (its boundaries slot): tach's is the Python
 * plugin's.
 */
export interface BoundarySource {
  /** The source's name, as scaffold import takes it. */
  name: string;
  /** The declaration file, found at or above the project root. */
  file: string;
  /** The command that checks what the file declares, as a drafted bullet's over: line names it ("tach check"). */
  checker: string;
  /** The file read into one record per module; a malformed file is refused with its line. */
  read(projectRoot: string, file: string): BoundaryModule[];
  /** The test a drafted bullet's via: line names for one module's check. */
  testName(check: "dependencies" | "interface", id: string): string;
  /** The test file the drafts' via: tests name, for a human to place. */
  tests(modules: readonly BoundaryModule[]): string;
}
