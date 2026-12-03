/**
 * Language-agnostic Mirrors plugin interfaces (pluginApi 5):
 *
 *   1. Off-loop language extraction (`syntax.mirrors`): `MirrorExtractor`
 *      reads one source file into `FileMirrorFacts` (candidate sets, literal
 *      values, typed strings, type shapes, imports, chains, parsers,
 *      differs-on-purpose marks, bounded side-effect calls, and derivation
 *      universes). May use a language compiler or tree-sitter parser.
 *
 *   2. Hook-fast advice scanning (`syntax.mirrorsAdvice`):
 *      `MirrorAdviceSyntax` is pure JavaScript with zero compiler or
 *      tree-sitter imports, supplying comment stripping, list/import scanning,
 *      and language-idiomatic suggestions for write-time advice and git-mined
 *      migration arrows.
 *
 *   3. Engine replacement or wrapping (`provides: { mirrors: true }` or
 *      `extends: "mirrors"`): `MirrorsProvider` on `PluginModule.mirrors`
 *      replaces or wraps `read` and `advise` while preserving caching, hooks,
 *      session deduping, orient, query mirrors, CI, and Scope.
 *
 * Types only: importing this module adds nothing to any hook's runtime closure.
 */

import type { Form, MigrationArrow, MirrorReading } from "./model.ts";
import type { Advice, AdviceIndex, AdviceTuning, AdviceUniverse, AdviceUniverseKind, Home } from "./advice.ts";
import type { FunctionEffects } from "./motifs.ts";
import type { EqualsChainSite, ParserSite, Shape, ValueSite } from "./restatements.ts";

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
  /** Whether the file is not statically type-checked (e.g. plain JS or `@ts-nocheck`). */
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
  /** Short language tag for git-mined migration arrows (e.g. `"ts"`, `"py"`, `"rs"`, `"go"`). */
  migrationLanguage: string;
  /** Git glob pathspecs for migration history scanning (e.g. `["*.py"]`). */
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
  /** Canonical module identifier for a tracked file (e.g. `"src/foo"`, `"app.models"`). */
  canonicalFile(file: string): string;
  /** Whether a tracked file is a package/module index file (e.g. `index.ts`, `__init__.py`, `mod.rs`). */
  isIndexFile?(file: string): boolean;
  /** Format an import statement for reusing `home` from `fromFile`. */
  formatImport?(fromFile: string, home: Home, importExtension: boolean): string;
  /** Format the prefix shown before `formatImport` when `home.exported` is false (e.g. `"export it there as \`NAME\` first, then "` in TypeScript). */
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
