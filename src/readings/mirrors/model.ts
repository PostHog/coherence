/**
 * The mirror reading's model: what a reading holds, as plain data a record
 * can keep and orient can read without loading the reading itself.
 */

export type Form =
  | "array" | "set" | "keys" | "values" | "column" | "alternation" | "union" | "cases"
  | "doc-alternation" | "doc-table" | "prose"
  | "folder" | "closure" | "exports" | "reads";

export const DOC_FORMS: ReadonlySet<Form> = new Set<Form>(["doc-alternation", "doc-table", "prose"]);
/** Sets code derives: never kept by hand, so a finding needs a literal on its other side. */
export const DERIVED: ReadonlySet<Form> = new Set<Form>(["folder", "closure", "exports", "reads"]);

export type Verdict = "drifted" | "latent" | "duplicate";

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
  /** For an object's keys: the named type the object is declared as or satisfies (`Command` in `const x: Command = {…}`), a utility type such as Record aside. */
  type?: string;
  /** For an object's keys: read only by property access where it is declared, never iterated or keyed: a record's attributes, not a set's members. */
  record?: boolean;
  /** For a list: the member type it is declared with (`HookEvent` in `ReadonlySet<HookEvent>` or `new Set<HookEvent>(…)`), when it names one. */
  elementType?: string;
  /** For an alternation in a pattern: the words the pattern writes besides the alternation (`app`, `route` around `ts|tsx|js`), sorted; the list is that pattern's. */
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
  verdict: Verdict;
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

export interface MirrorReading {
  /** The revision as asked for (HEAD by default). */
  rev: string;
  /** The commit it resolved to. */
  commit: string;
  /** Milliseconds the reading took, and per phase. */
  ms: number;
  phases: Record<string, number>;
  sets: number;
  /** The code files the reading parsed (TypeScript and JavaScript). */
  read: number;
  /** The tracked files in a language the reading does not parse, counted by extension: `{ ".py": 4123 }`. */
  unread: Record<string, number>;
  groups: Group[];
  /** The restatements nothing holds equal, in rank order: the count later readings must not exceed. */
  restatements: Restatement[];
  /** How many restatements an import, a type or a declared mirror holds: found, and not counted. */
  held: number;
  /** The restatements the config's restatements key excludes, each naming the entry that excluded it: never counted, never lost. */
  excluded: Restatement[];
  /** Named by a test that reads every copy: counted apart from held and unheld so a test that only mentions a copy never lowers unheld as a fix. */
  testNamed: Restatement[];
  /** Bare unnamed literals repeated across files: counted apart from unheld so removing a constant's name reads as reclassified, never as fixed. */
  unnamed?: Restatement[];
  /** Declared different on purpose by a comment at the copy. */
  declared: Restatement[];
  /** The rules the reading applied, as a digest: a count is compared with another only under the same rules. */
  rules: string;
  /** Directional import migrations mined from git history (migrations.ts): A ==> B scoped to the folder that migrated. */
  migrations?: MigrationArrow[];
  /** Present when the migration git log scan hit the buffer limit or could not run: never silently treated as zero arrows. */
  migrationsNote?: string;
  /** Repeated bounded side-effect motifs across production files (motifs.ts): countable boundary complexity to consolidate. */
  motifs?: EffectMotif[];
  /** The index write-time advice looks a hook's writes up against, kept beside the reading (advice.ts); left out of what query mirrors prints. */
  advice?: import("./advice.ts").AdviceIndex;
}

/** One directional import migration mined from git history: files repeatedly replaced `from` with `to` inside `scope`. */
export interface MigrationArrow {
  /** Canonical source import as "<module>::<symbol>" (e.g. "node:child_process::spawnSync"). */
  from: string;
  /** Canonical target import as "<module>::<symbol>" (e.g. "src/lifecycle/work-meter::spawnSync"). */
  to: string;
  /** Language of the migrated files. */
  language: "ts" | "py";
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
  /** Resolved repo-relative path for an internal TS target (e.g. "src/ui/Card.tsx" or "src/foo/index.ts"), for accurate import suggestions. */
  targetFile?: string;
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

/** A repeated side-effect boundary motif across production files (atomic writes, file locks, temp dirs, localStorage, fetch, etc.). */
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

/** The config's keys, and the classes the reading derives itself: a generated file (its generator holds it), a migration (frozen on purpose), an example app (it states its own copy). */
export type ConfigExclusionKey = keyof RestatementConfig;
export type DerivedExclusionKey = "generated" | "migrations" | "examples" | "owned";
export type ExclusionKey = ConfigExclusionKey | DerivedExclusionKey;
export const EXCLUSION_KEYS: readonly ConfigExclusionKey[] = ["data", "scripts", "values"] as const satisfies readonly ConfigExclusionKey[];
export const DERIVED_EXCLUSION_KEYS: readonly DerivedExclusionKey[] = ["generated", "migrations", "examples", "owned"] as const satisfies readonly DerivedExclusionKey[];

/** The config entry that excluded a restatement: its key, and the glob or pattern as the config writes it. */
export interface Exclusion {
  key: ExclusionKey;
  entry: string;
}

/**
 * The kinds of restatement: two sets that differ by one member (live
 * drift); a list that is a strict part of another, typed as plain strings
 * (a subset nothing types); an exact regular expression written in two or
 * more files, or a `===` chain matching a named set (a rule); two functions
 * that parse text into one type checking the same fields (a parser); one
 * value bound to a named constant at one or more live sites and restated in
 * another file (a constant); and two equal sets (a copy).
 */
export type RestatementKind = "drift" | "subset" | "rule" | "parser" | "constant" | "copy";

export interface RestatementSite {
  file: string;
  /** 0 when the file has no line for it (a manifest value it could not place). */
  line: number;
  /** The constant or list the value is bound to there, when it is bound to one. */
  name?: string;
}

/**
 * A restatement: one value, a literal of 16 or more characters or a set of
 * three or more members, at live sites in two or more files, where no site
 * imports it from another and no test, type or declared mirror holds the
 * copies equal.
 */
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
  /** Every site is a build tool's config (rollup, jest, webpack…), where each package states its own: ranked last, never excluded. */
  buildConfig?: boolean;
  /** A regular expression with no word or extension of its own (a camelCase split, a trailing-parentheses strip): ranked last within its standing. */
  idiom?: boolean;
  /** The other forms of the same family (a list, its rule, its subset), listed under the strongest and counted once. */
  forms?: Pick<Restatement, "kind" | "value" | "sites">[];
}

/** A build tool's own config: its strings are the tool's settings, ranked last by the reading and never advised at a write. */
export const BUILD_CONFIG = /(?:^|\/)(?:rollup|rolldown|jest|webpack|vite|vitest|tsup|babel|esbuild|eslint|prettier|postcss|tailwind|next|nuxt|svelte|astro|playwright|karma|metro|rspack|turbo|electron\.vite)\.config\.[^/.]+$|(?:^|\/)vite\.[\w-]+\.[cm]?[jt]s$/;
