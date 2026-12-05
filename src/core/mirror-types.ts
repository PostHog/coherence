/**
 * Pure Mirrors data and plugin interfaces (types only, zero runtime code, zero
 * `node:*` imports): kept in Layer 0 so substrate (`src/plugins/plugin.ts`)
 * and Layer 2 (`src/readings/mirrors/`) share one set of definitions without
 * upward layer imports.
 */

export type Form =
  | "array" | "set" | "keys" | "values" | "column" | "alternation" | "union" | "cases"
  | "doc-alternation" | "doc-table" | "prose"
  | "folder" | "closure" | "exports" | "reads";

export type MirrorVerdict = "drifted" | "latent" | "duplicate";

/** One set as a finding names it: where it is, what it is, and what it holds. */
export interface SetRef {
  file: string;
  /** 0 for a universe, which has no line of its own. */
  line: number;
  name: string;
  form: Form;
  /** The compiler holds these to a type (`Record<Kind, …>`, an exhaustive switch): not kept by hand. */
  checked: boolean;
  members: string[];
  /** For an import closure: the files whose imports it follows, as the list spells them. */
  of?: string[];
  /** For the import closure of a list of files: where that list is, as file:line. */
  list?: string;
  /** For an object's keys: the named type the object is declared as or satisfies, a utility type such as Record aside. */
  type?: string;
  /** For an object's keys: read only by property access where it is declared, never iterated or keyed: a record's attributes, not a set's members. */
  record?: boolean;
  /** For a list: the member type it is declared with, when it names one. */
  elementType?: string;
  /** For an alternation in a pattern: the words the pattern writes besides the alternation, sorted; the list is that pattern's. */
  context?: string[];
}

export interface Missed {
  /** The commit, abbreviated to seven characters. */
  commit: string;
  subject: string;
  member: string;
  /** Which side the commit grew alone. */
  side: "a" | "b";
}

export interface MirrorHistory {
  /** Commits that grew both sides by the same name, the birth of neither. */
  together: string[];
  /** Shared names added to each side in different commits. */
  lagged: string[];
  /** Commits that grew one side by a name now only on that side. */
  missed: Missed[];
}

export interface Finding {
  /** The hand-kept side. */
  a: SetRef;
  b: SetRef;
  verdict: MirrorVerdict;
  shared: string[];
  onlyA: string[];
  onlyB: string[];
  /** A third set that accounts for the difference: A is B together with it. */
  union?: SetRef;
  jaccard: number;
  containment: number;
  score: number;
  overlapScore: number;
  historyScore: number;
  /** The other sets equal to one side: the copies this finding stands for. */
  copies: SetRef[];
  history?: MirrorHistory;
}

/** Findings that share a cluster: one question for the reader, ranked by its strongest finding. */
export interface Group {
  rank: number;
  score: number;
  overlapScore: number;
  historyScore: number;
  findings: Finding[];
}

/** One directional import migration mined from git history: files repeatedly replaced `from` with `to` inside `scope`. */
export interface MigrationArrow {
  /** Canonical source import as "<module>::<symbol>". */
  from: string;
  /** Canonical target import as "<module>::<symbol>". */
  to: string;
  /** Language tag of the migrated files. */
  language: string;
  /** True when both sides carry the same symbol name (or same module basename for default exports). */
  sameSymbol: boolean;
  /** Distinct files that replaced `from` with `to`. */
  files: number;
  /** Abbreviated commit SHAs where the migration occurred (most recent first). */
  commits: string[];
  /** Fraction of replacements in the forward direction: forward / (forward + reverse). */
  directionality: number;
  /** Net additions minus removals of `from` over the scanned history window (negative means shrinking). */
  netDelta: number;
  /** Lowest common ancestor folder of the files that migrated ("" for the project root). */
  scope: string;
  /** Whether `from` is still importable at the reading's revision (an external package/built-in or a tracked file). */
  liveSource: boolean;
  /** Whether `to` is importable at the reading's revision. */
  liveTarget: boolean;
  /** Resolved repo-relative path for an internal target, for accurate import suggestions. */
  targetFile?: string;
  /** Production files inside `scope` at this revision still importing `from`. */
  remaining?: number;
  /** Sample of production files still importing `from` (capped and sorted). */
  remainingFiles?: string[];
}

/** Two or more active (remaining > 0) migration arrows that overlap in scope — either chained (A ==> B ==> C) or forked (A ==> B and A ==> C). */
export interface StackedMigration {
  kind: "chain" | "fork";
  /** Shared pivot import ("<module>::<symbol>"): B for a chain (A ==> B ==> C), A for a fork (A ==> B / A ==> C). */
  pivot: string;
  /** Language tag of the overlapping arrows. */
  language: string;
  /** Overlapping scope folder (the deeper of the participating arrows' scopes). */
  scope: string;
  /** Participating active arrows (sorted deterministically). */
  arrows: Array<{ from: string; to: string; files: number; remaining: number }>;
}

/** One function site implementing a bounded side-effect motif. */
export interface EffectSite {
  file: string;
  fn: string;
  line: number;
  exported: boolean;
}

/** An exported helper inside an effect-motif cluster already used by two or more other files. */
export interface EffectWrapper {
  file: string;
  name: string;
  callers: number;
}

/** A repeated side-effect boundary motif across production files. */
export interface EffectMotif {
  /** Bounded side-effect primitives in this cluster, rarest first. */
  primitives: string[];
  /** Distinct production files directly calling this motif. */
  files: number;
  /** Exported helpers in the cluster already encapsulating it for callers. */
  wrappers: EffectWrapper[];
  /** Non-wrapper files still hand-rolling the raw primitives: the complexity count to lower. */
  rawFiles: number;
  /** Rarity-weighted score: sum(bits) * log2(files). */
  score: number;
  /** Concrete function sites implementing the motif. */
  sites: EffectSite[];
}

/** The config's restatements key: the project facts the reading cannot derive. */
export interface RestatementConfig {
  /** Globs of seed, demo and example files whose literals restate lists on purpose; still code for every other reading. */
  data: string[];
  /** Globs of standalone scripts, which run alone: a copy there is left as it is. */
  scripts: string[];
  /** Regular expressions a deliberate shared value matches. */
  values: string[];
}

export type ConfigExclusionKey = keyof RestatementConfig;
export type DerivedExclusionKey = "generated" | "migrations" | "examples" | "owned";
export type ExclusionKey = ConfigExclusionKey | DerivedExclusionKey;

/** The config entry that excluded a restatement: its key, and the glob or pattern as the config writes it. */
export interface Exclusion {
  key: ExclusionKey;
  entry: string;
}

export type RestatementKind = "drift" | "subset" | "rule" | "parser" | "constant" | "copy";

export interface RestatementSite {
  file: string;
  /** 0 when the file has no line for it (a manifest value it could not place). */
  line: number;
  /** The constant or list the value is bound to there, when it is bound to one. */
  name?: string;
}

export interface Restatement {
  kind: RestatementKind;
  /** The literal, for a value; the members the sets share, for a set. */
  value: string;
  members?: string[];
  /** For drift: the one member only one side holds, and the side that lacks it as file:line. */
  odd?: { member: string; lacks: string };
  sites: RestatementSite[];
  /** Where the value would live once: one module the rest import, a plugin's manifest, or a test that holds the copies equal; for an excluded one, why it is left as it is. */
  source: string;
  score: number;
  /** Set on an excluded restatement alone: the config entry that excluded it. */
  by?: Exclusion;
  /** History's standing: 1 already diverged, 2 changed apart, 3 changed together, 4 never changed (or no history read). */
  standing?: number;
  /** Its sites lie in different parts of the project (a plugin, a package, a top folder). */
  crossPackage?: boolean;
  /** Test file that names every site's file and the list/constant/value (counted apart from held). */
  test?: string;
  /** Declared different on purpose by a comment at the copy: how its behavior differs. */
  declared?: string;
  /** Every site is a build tool's config, where each package states its own: ranked last, never excluded. */
  buildConfig?: boolean;
  /** A regular expression with no word or extension of its own: ranked last within its standing. */
  idiom?: boolean;
  /** The other forms of the same family (a list, its rule, its subset), listed under the strongest and counted once. */
  forms?: Pick<Restatement, "kind" | "value" | "sites">[];
}

/** One named home the advice index keeps. */
export interface Home {
  name: string;
  file: string;
  line: number;
  exported: boolean;
}

export type AdviceRule = Home &
  ({ kind: "regex"; pattern: string; flags: string } | { kind: "set"; members: string[] }) & {
    copies: string[];
  };

export type AdviceUniverseKind = "union" | "enum" | "keys";

/** A declared derivation source (exported string union, string enum, or registry object's keys) that a runtime hand list would duplicate. */
export interface AdviceUniverse {
  kind: AdviceUniverseKind;
  name: string;
  file: string;
  line: number;
  members: string[];
  /** Direct type-only project imports of `file` (for `keys` universes), so an upstream source file is never flagged against a downstream `Record<SourceType, ...>`. */
  typeDeps?: string[];
}

/** Compact component boundary snapshot carried in `advice.json` so write-time Mirrors advice never suggests importing upward, across an exposed surface, or into a component cycle. */
export interface AdviceBoundaries {
  layers?: Record<string, string[]>;
  components: { folder: string; layer?: string; exposes?: string[] }[];
  componentImports?: Record<string, string[]>;
}

export interface AdviceIndex {
  version: number;
  commit: string;
  at: string;
  /** Whether the project writes an import's extension or leaves it off. */
  importExtension: boolean;
  /** Folders whose files are tests by the project's rule: files the advice never speaks in. */
  testFolders: string[];
  /** The example apps' folders as regular expressions: files the advice never speaks in. */
  quiet: string[];
  constants: (Home & { value: string; copies: string[] })[];
  lists: (Home & { members: string[]; copies: string[]; ordered?: boolean; unnamed?: true; copyLines?: Record<string, number> })[];
  rules: AdviceRule[];
  parsers: (Home & { type: string; fields: string[]; copies: string[] })[];
  /** Scoped git-mined migration arrows whose source is still importable: PreToolUse warns when a write resurrects `from`. */
  migrations?: MigrationArrow[];
  /** Declared derivation sources (exported string unions, string enums, and registry object keys) so first-time hand lists are steered to derive instead of enumerating. */
  universes?: AdviceUniverse[];
  /** A test that already holds a copy equal across a boundary: the precedent a file that cannot import is pointed to. */
  precedent?: string;
  /** For each home's file, the project files it imports, directly or not: a file among them importing the home back would make a cycle. */
  reaches?: Record<string, string[]>;
  /** Each project file's own imports of project files, types left out: what importing a home brings into the file that imports it. */
  importsOf?: Record<string, string[]>;
  /** The files a package's bin or scripts run directly: a script that runs when imported, so never a home to import from. */
  runs?: string[];
  /** The project's programs, each by the files it starts from. */
  programs?: string[][];
  /** The modules that are mostly facts by their text (constants and types, no class, a function at most). */
  factLike?: string[];
  /** The modules that hold facts and nothing else (imports, types, constants bound to literals). */
  factModules?: string[];
  /** The folders holding a package.json of their own below the root. */
  packageDirs?: string[];
  /** Compact component boundary snapshot (layers, exposed surfaces, component reliance) for layer-aware reuse advice. */
  boundaries?: AdviceBoundaries;
}

export interface MirrorReading {
  /** The revision as asked for (HEAD by default). */
  rev: string;
  /** The commit it resolved to. */
  commit: string;
  /** Milliseconds the reading took, and per phase. */
  ms: number;
  phases: Record<string, number>;
  sets: number;
  /** The code files the reading parsed. */
  read: number;
  /** The tracked files in a language the reading does not parse, counted by extension. */
  unread: Record<string, number>;
  groups: Group[];
  /** The restatements nothing holds equal, in rank order: the count later readings must not exceed. */
  restatements: Restatement[];
  /** How many restatements an import, a type or a declared mirror holds: found, and not counted. */
  held: number;
  /** The restatements the config's restatements key excludes, each naming the entry that excluded it. */
  excluded: Restatement[];
  /** Named by a test that reads every copy. */
  testNamed: Restatement[];
  /** Bare unnamed literals repeated across files. */
  unnamed?: Restatement[];
  /** Declared different on purpose by a comment at the copy. */
  declared: Restatement[];
  /** The rules the reading applied, as a digest. */
  rules: string;
  /** Directional import migrations mined from git history. */
  migrations?: MigrationArrow[];
  /** Active unfinished migrations that overlap in scope (A ==> B ==> C chains or A ==> B / A ==> C forks). */
  stackedMigrations?: StackedMigration[];
  /** Present when the migration git log scan hit the buffer limit or could not run. */
  migrationsNote?: string;
  /** Repeated bounded side-effect motifs across production files. */
  motifs?: EffectMotif[];
  /** The index write-time advice looks a hook's writes up against, kept beside the reading. */
  advice?: AdviceIndex;
}

export type AdviceClass = "constant" | "list" | "rule" | "parser" | "migration" | "universe";

export interface AdviceTuning {
  files: readonly { key: string; entry: string; test: (file: string) => boolean }[];
  /** A list is named when every member is (both `restatements.values` and `restatements.advice.values`). */
  values: readonly { key: string; entry: string; test: (value: string) => boolean }[];
  /** Patterns from `restatements.advice.values` alone: silences migration arrows without letting count-level `restatements.values` mute them. */
  adviceValues: readonly { key: string; entry: string; test: (value: string) => boolean }[];
  off: readonly AdviceClass[];
}

export interface Advice {
  /** The family: one class and one home, the unit a session is told once. */
  family: string;
  cls: AdviceClass;
  home: Home;
  /** The value the copy restates: a constant's, a list's members; none for a rule or a parser. */
  values: string[];
  text: string;
  /** The write binds the home's own name: a move as often as a copy, which the write alone cannot tell, so it is said at the stop, and only if the home still defines the name. */
  second?: true;
}

export interface FunctionEffects {
  file: string;
  fn: string;
  line: number;
  exported: boolean;
  /** Distinct bounded side-effect primitives called directly in this function body. */
  primitives: string[];
}

/** One place a literal value is written. */
export interface ValueSite {
  file: string;
  line: number;
  /** The variable the literal initializes, when it initializes one. */
  bound?: string;
  exported: boolean;
  /** Written as a regular expression's source. */
  regex?: boolean;
  /** Flags on a regular expression literal, when `regex` is true. */
  flags?: string;
  /** Bound to a constant at the module's top level: a name another file could import. */
  topLevel?: boolean;
}

/** A `||`-joined chain of `===` string-literal comparisons on one receiver. */
export interface EqualsChainSite {
  file: string;
  line: number;
  members: string[];
  text: string;
  bound?: string;
}

/** A type's fields as its declarations write them: an interface, or a type alias of an object type. */
export interface Shape {
  fields: string[];
  /** The fields written with `?`. */
  optional: string[];
  /** An index signature: the type is a set keyed by its members, not a record of fields. */
  indexed: boolean;
  /** The named types it extends or intersects, whose fields it has too. */
  bases: string[];
}

export interface ParserSite {
  file: string;
  line: number;
  name: string;
  exported: boolean;
  type: string;
  fields: string[];
}

/** Options passed to a mirror reading (MirrorsProvider.read). */
export interface MirrorOptions {
  /** HEAD when absent. */
  rev?: string;
  /** False skips the git history pass. */
  history?: boolean;
  /** Override whether migration arrows are mined (defaults to `history !== false`). */
  migrations?: boolean;
  /** True keeps the pairs no verdict holds (loose overlaps), for study. */
  all?: boolean;
}

/** One candidate literal or derived set extracted from a source file. */
export interface MirrorSetCandidate {
  line: number;
  name: string;
  form: Form;
  members: string[];
  /** Unique origin key within the reading: declarations sharing an origin never pair. */
  origin: string;
  checked: boolean;
  /** A switch/match with a default/wildcard arm: a label it lacks is handled, not missed. */
  open?: boolean;
  /** An object/map's declared named type. */
  type?: string;
  /** An object/map read only by property access where declared, never iterated or keyed. */
  record?: boolean;
  /** A list's declared member type. */
  elementType?: string;
  /** An alternation's surrounding words in its pattern. */
  context?: string[];
  /** A list bound at module scope. */
  topLevel?: boolean;
  exported?: boolean;
  usedAsSet?: boolean;
}

/** One static import statement extracted from a source file. */
export interface MirrorModuleImport {
  spec: string;
  typeOnly: boolean;
  names: string[];
}

/** Input passed to `MirrorExtractor.extract` for one tracked source file. */
export interface MirrorFileInput {
  root: string;
  file: string;
  text: string;
  isTest: boolean;
}

/** Language-agnostic mirror facts extracted from a single source file (off-loop). */
export interface FileMirrorFacts {
  sets: MirrorSetCandidate[];
  values: { value: string; site: ValueSite }[];
  /** Strings held by literal types in this file. */
  typed?: string[];
  /** Whether the file is not statically type-checked. */
  untyped?: boolean;
  /** Named record/interface shapes declared at top level in this file. */
  shapes?: Record<string, Shape[]>;
  imports: MirrorModuleImport[];
  /** Dynamically loaded module specifiers (`import("...")`). */
  dynamic?: string[];
  /** True when the file holds only imports, types, and literal constants. */
  factsOnly?: boolean;
  /** `||`-joined `===` / `==` string-literal chains on one receiver. */
  chains?: EqualsChainSite[];
  /** Functions that parse structured text into a named type checking two or more fields. */
  parsers?: ParserSite[];
  /** `differs on purpose from <home>: <why>` comments in this file. */
  declarations?: { line: number; home: string; why: string }[];
  /** Direct-body bounded side-effect primitives per function in non-test production code. */
  effects?: FunctionEffects[];
  /** Exported string-literal unions, string enums, and registry keys for write-time universe advice. */
  universes?: AdviceUniverse[];
  /** Identifier tokens for background rarity counts. */
  identifiers?: string[];
  /** String literal texts whose words contribute to background rarity counts. */
  strings?: string[];
}

/**
 * Off-loop Mirrors extractor (`syntax.mirrors` slot on a language plugin).
 * May use a language compiler or tree-sitter parser; never loaded in hooks.
 */
export interface MirrorExtractor {
  /** Extract mirror facts from one tracked source file. */
  extract(input: MirrorFileInput): FileMirrorFacts | Promise<FileMirrorFacts>;
  /** Resolve an import specifier from `from` to a tracked project file path. */
  resolveImport?(tracked: ReadonlySet<string>, from: string, spec: string): string | undefined;
  /** Platform or standard-library strings owned outside the project. */
  platform?(root: string): ReadonlySet<string>;
  /** Background vocabulary words for rarity prior counts (e.g. language stdlib typings). */
  prior?(): readonly string[];
  /** Whether an import specifier explicitly writes a file extension (for `importExtension` detection). */
  hasImportExtension?(spec: string): boolean;
  /** Language-specific program entrypoints (e.g. package.json / bundler configs). */
  programs?(root: string, rev: string, paths: readonly string[], isTest: (file: string) => boolean, readAll: (files: readonly string[]) => Map<string, string>): string[][];
  /** Files executed directly as scripts/bins (never advised as importable homes). */
  scriptsRun?(root: string, rev: string, paths: readonly string[], readAll: (files: readonly string[]) => Map<string, string>): string[];
}

/** A string list literal found in hook-time text scanning. */
export interface AdviceListMatch {
  raw: string;
  members: string[];
  index: number;
  asSet: boolean;
}

/** Fast homes extracted from a single written file for the session overlay. */
export type AdviceOverlayHomes = Pick<AdviceIndex, "constants" | "lists" | "rules" | "parsers">;

/**
 * Hook-fast Mirrors advice syntax (`syntax.mirrorsAdvice` slot on a language plugin).
 * Must be pure JavaScript with zero compiler or tree-sitter imports so hooks
 * stay within their millisecond latency budget.
 */
export interface MirrorAdviceSyntax {
  /** Short language tag for git-mined migration arrows. */
  migrationLanguage: string;
  /** Git glob pathspecs for migration history scanning. */
  migrationPathspecs: readonly string[];
  /**
   * When true, this plugin participates in git-mined migration arrows only
   * (no constant/list/rule/parser/universe write-time advice for this language).
   */
  migrationsOnly?: true;
  /** Whether a file matched by the language's file rule is accepted for advice and migrations (default: true). */
  acceptsFile?(file: string): boolean;
  /** Line-start regex matching comments, used to check leading `@generated` headers. */
  commentLead: RegExp;
  /** Strip comments from source text while preserving string literals and line count. */
  stripComments?(text: string): string;
  /** Find string list/set/tuple literals of 3+ strings in comment-stripped code. */
  extractLists?(code: string): AdviceListMatch[];
  /** Extract canonical `"<module>::<symbol>"` value imports from file text. */
  extractImports(file: string, text: string): Set<string>;
  /**
   * Optional: extract canonical target module paths re-exported by `file` when
   * the language has separate re-export syntax not returned by `extractImports`
   * (e.g. TypeScript `export { ... } from`, `export * from`, `export * as ns from`).
   */
  extractReExports?(file: string, text: string): Set<string>;
  /** Canonical module identifier for a tracked file. */
  canonicalFile(file: string): string;
  /** Whether a tracked file is a package/module index file. */
  isIndexFile?(file: string): boolean;
  /** Format an import statement for reusing `home` from `fromFile`. */
  formatImport?(fromFile: string, home: Home, importExtension: boolean): string;
  /** Format the prefix shown before `formatImport` when `home.exported` is false. */
  formatPrivatePrefix?(home: Home): string;
  /** Format the suffix appended to a restatement's source when the chosen home is not public/exported. */
  formatPrivateSource?(home: Pick<Home, "name" | "file">): string;
  /** Format a migration target import suggestion for `fromFile`. */
  formatMigrationImport(arrow: Pick<MigrationArrow, "language" | "to" | "targetFile">, fromFile: string, importExtension: boolean): string;
  /** Format write-time advice for a hand list matching a declared derivation universe. */
  formatUniverseAdvice?(u: AdviceUniverse, fromFile: string, writtenSize: number, importExtension: boolean, across: boolean, missing?: string): string;
  /** Names already imported in `text` or `existing`, so advice stays quiet when already imported. */
  importedNames?(text: string, existing: string): Set<string>;
  /** Top-level names defined in `text` (for move-vs-duplicate checks at session stop). */
  definedNames?(text: string): Set<string>;
  /** Whether a file's text is mostly facts (constants and types, little or no logic). */
  mostlyFacts?(text: string): boolean;
  /** Whether a quoted string plays a constant's role (false for list members, map keys, markup attributes, enum definitions). */
  sameRole?(code: string, at: number, length: number, value: string): boolean;
  /** Extract top-level homes from a written file for the session overlay. */
  extractHomes?(file: string, text: string): AdviceOverlayHomes;
  /** Extract regular-expression literals in comment-stripped code. */
  extractRegexes?(code: string): { pattern: string; flags: string }[];
  /** Extract equality-chain member sets in comment-stripped code (`x === "a" || x === "b"`). */
  extractEqualsChains?(code: string): string[][];
  /** Extract structured JSON parsers in file text. */
  extractParsers?(text: string): { type: string; fields: string[] }[];
  /** Whether a file is a build tool config (ranked last by readings, quiet at write time). */
  isBuildConfig?(file: string): boolean;
  /** Whether a file's base name marks it as a test in this language (beyond core patterns). */
  isTestBaseName?(base: string): boolean;
  /** Whether text contains a relative or project-local import (used to keep standalone scripts quiet on external-to-internal migrations). */
  hasProjectImport?(text: string): boolean;
  /** Optional stem extractor for on-demand local folder checks (strip file extension). */
  fileStem?(base: string): string | undefined;
}

/** Input passed to `MirrorsProvider.advise` for one file write. */
export interface MirrorAdviceInput {
  root: string;
  file: string;
  text: string;
  existing?: string;
  priorImports?: string;
  /** Projected full post-edit file text (`string`), `null` when a partial edit could not be projected, or `undefined` when `text` is already the full file. */
  postEditText?: string | null;
  index: AdviceIndex;
  tuning?: AdviceTuning;
}

/**
 * A Mirrors engine provider (`provides: { mirrors: true }` or `extends: "mirrors"`).
 * Returned by `PluginModule.mirrors(context)`.
 */
export interface MirrorsProvider {
  /** Compute a full mirror reading at one git revision (off-loop). */
  read(root: string, options?: MirrorOptions): Promise<MirrorReading>;
  /** Compute write-time advice for one file write against the kept advice index (hook-fast). */
  advise?(input: MirrorAdviceInput): Advice[];
}

/** Context handed to `PluginModule.mirrors`. */
export interface MirrorsContext {
  root: string;
  /** The Mirrors provider beneath this plugin (the bundled default or an earlier provider). */
  base?: MirrorsProvider;
}
