/**
 * The plugin interface as a plugin imports it: `@posthog/coherence/plugin`.
 * Every name of Coherence's a plugin's code may use is exported here, and a
 * plugin uses no other: the bundled plugins import the core only through this
 * module (a structural test holds them to it), so a plugin ejected into a
 * project (coherence plugin eject) reads from the installed package exactly
 * what it read bundled. A name a plugin needs that is not here is exported
 * here, never reached for in the core's own modules.
 *
 * The core never imports this module: it lives in Layer 3 (`composers`), so
 * lower layers cannot reach it and hooks never pull its transitive closure.
 */

export * from "../plugin.ts";
export {
  hintedFiles,
  isTestPath,
  outsideOfFolder,
  parseName,
  rangeContains,
  statementStartLine,
  withinFolder,
  type AdapterBounds,
  COHERENCE_ENFORCER,
  type CheckerBoundary,
  type Definition,
  type Ladder,
  type LanguageAdapter,
  type ServerSymbol,
  type Occasion,
  type Position,
  type Range,
  type ReferenceSite,
  type Refutation,
  type ResolveHint,
  type Resolved,
  type Rung,
  type SiteForm,
  type StagedSite,
  type Visibility,
} from "../../adapters/adapter.ts";
export { declaredInstrument, declaredLanguageOf, type DeclaredLanguage } from "../../adapters/declared-config.ts";
export { escape, handlerName, lineOf, NEXT_ROUTE_METHODS, REMIX_ROUTE_EXPORTS, spanOf, throughOf, type EntranceCandidate, type EntranceSyntax } from "../../adapters/entrance-candidates.ts";
export { COHERENCE_FROM, installedPackage, locateServer, packageFile, projectFrom, type ServerLocation } from "../../adapters/installed.ts";
export { JsonRpcClient, RpcError } from "../../adapters/jsonrpc.ts";
export { languageOfFile } from "../../adapters/language-files.ts";
export { serverExtensions } from "../languages.ts";
export { startParsers } from "../syntax-trees.ts";
export { exclusionOf, fileIdentity, horizonFolders, keepHorizonFiles, keepProjectFiles, nestedCheckouts, nestedFolder, neverWalkedName, projectListing, repositoryTop, walkBounds, walkedProjectFiles, type ProjectListing } from "../../adapters/project-files.ts";
// TOML's line lookup is exported under its own name: entrance detection has a lineOf of its own.
export { lineOf as tomlLineOf, parseToml, TomlError, type TomlTable, type TomlValue } from "../../adapters/toml.ts";
export { isSourceFile, toRelative, type ImportTarget } from "../../adapters/source.ts";
export { configRecord } from "../../adapters/project-config.ts";
export { killTree } from "../../enforcement/totality.ts";
export { readOwners, ScaffoldError, type BoundaryModule, type BoundarySource, type Exposure, type Literal } from "../../core/pure.ts";
export { spawn, spawnSync } from "../../core/index.ts";
export { typescriptCompiler } from "../specifiers.ts";
export type { InterfaceSymbol } from "../../observation/interfaces.ts";
export { DERIVED, DERIVED_EXCLUSION_KEYS, DOC_FORMS, EXCLUSION_KEYS, type EffectMotif, type EffectSite, type EffectWrapper, type Exclusion, type ExclusionKey, type Finding, type Form, type Group, type MigrationArrow, type MirrorHistory, type MirrorReading, type Restatement, type RestatementConfig, type RestatementKind, type RestatementSite, type SetRef, type StackedMigration, type Verdict } from "../../readings/mirrors/model.ts";
export { Counts, Rarity, RARITY_MIN, wordsOf } from "../../readings/mirrors/rarity.ts";
export { equalsChainsIn, exactRegexKey, regexWords, setKey, wordsIn } from "../../readings/mirrors/predicates.ts";
export { DIFFERS, NO_EXCLUSIONS, ownerOf, restatementsOf, sourceOf, type DeclaredPair, type EqualsChainSite, type Exclusions, type ImportFact, type ParserSite, type RestatementInput, type Shape, type ValueSite } from "../../readings/mirrors/restatements.ts";
export { effectMotifsOf, extractEffectFunctions, type FunctionEffects } from "../../readings/mirrors/motifs.ts";
export { adviceMigrationsOf, annotateMigrationProgress, detectStackedMigrations, mineMigrations, parseGitMigrationLog, readMigrations, trackedModulesOf, tsAliasesOf } from "../../readings/mirrors/migrations.ts";
export { extractImports, fileDelegatesToTarget, formatMigrationImport, inScope, isSameFolderBarrelCaller, isSameFolderFacadeCaller, isSameLogicalSymbol, lcaFolder, splitImport } from "../../readings/mirrors/import-scan.ts";
export { unfinishedCallerCount } from "../../readings/mirrors/policy.ts";
export { ADVICE_CLASSES, ADVICE_VERSION, adviceFor, adviceForCore, adviceForProvider, loadAdvice, mostlyFacts, pathEntry, recordAdviceIndex, sameRole, sessionAdvice, structured, tuningAt, tuningOf, tuningProposals, withoutComments, type Advice, type AdviceClass, type AdviceIndex, type AdviceRule, type AdviceTuning, type AdviceUniverse, type AdviceUniverseKind, type Decline, type Home, type TuningProposal } from "../../readings/mirrors/advice.ts";
export { MirrorUnable, RULES, defaultMirrorsProvider, readMirrors, readMirrorsCore, regexAlternations, rulesDigest, stringAlternations } from "../../readings/mirrors/mirrors.ts";
export {
  GRAVITY_WELL_FAN_IN,
  HUB_EXTERNAL_FILE_FAN_IN,
  analyzeBoundaries,
  checkBoundaryWrites,
  checkHubContextBeforeWrite,
  computeBoundaryDelta,
  formatBoundaryDelta,
  formatHubContextNudges,
  hasBreakingExportEdit,
  hubContextForSession,
  isCleanFacadeHub,
  loadBoundaryCache,
  type BoundaryCache,
  type BoundaryDelta,
  type BoundaryFinding,
  type BoundaryReport,
  type CachedHub,
  type HubContextNudge,
  type MetricDelta,
} from "../../economy/boundaries.ts";
