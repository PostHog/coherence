/**
 * Standalone public surface for the `engines`-layer Mirrors component (`@posthog/coherence/mirrors`):
 * the full git-object mirror reading (`readMirrors`), threshold policy and
 * proposal helpers, and hook-fast write-time advice (`loadAdvice`, `adviceFor`,
 * `adviseFile`, `sessionAdvice`, `foldWrites`).
 *
 * Hooks never import this module statically (they load `recorded.ts` and
 * `advice.ts` directly so the hook closure never reaches `mirrors.ts`).
 */

export {
  DERIVED,
  DERIVED_EXCLUSION_KEYS,
  DOC_FORMS,
  EXCLUSION_KEYS,
  type EffectMotif,
  type EffectSite,
  type EffectWrapper,
  type Exclusion,
  type ExclusionKey,
  type Finding,
  type Form,
  type Group,
  type MigrationArrow,
  type MirrorHistory,
  type MirrorReading,
  type Restatement,
  type RestatementConfig,
  type RestatementKind,
  type RestatementSite,
  type SetRef,
  type StackedMigration,
  type Verdict,
} from "./model.ts";

export {
  MirrorUnable,
  RULES,
  defaultMirrorsProvider,
  readMirrors,
  readMirrorsCore,
  rulesDigest,
  type MirrorOptions,
} from "./mirrors.ts";

export {
  ADVICE_CLASSES,
  ADVICE_DIR,
  ADVICE_TUNING_KEYS,
  ADVICE_VERSION,
  adviceFor,
  adviceForCore,
  adviceForProvider,
  adviceStopText,
  adviseFile,
  foldWrites,
  keptDeclines,
  loadAdvice,
  pathEntry,
  readSessionAdvice,
  recordAdviceIndex,
  sessionAdvice,
  tuningAt,
  tuningOf,
  tuningProposals,
  tuningText,
  type Advice,
  type AdviceBoundaries,
  type AdviceClass,
  type AdviceIndex,
  type AdviceRule,
  type AdviceTuning,
  type AdviceUniverse,
  type AdviceUniverseKind,
  type Decline,
  type FileAdviceResult,
  type Home,
  type Loaded,
  type TuningProposal,
} from "./advice.ts";

export {
  MIRRORS_USAGE,
  SURFACE_SCORE,
  SURFACE_SHARED,
  alarmsOf,
  baseComparisonText,
  compareWithBase,
  crossFile,
  isAlarm,
  paradigmsText,
  proposalsOf,
  readingText,
  restatementCounts,
  restatementsText,
  surfaced,
  unfinishedCallerCount,
  type ProposedPair,
} from "./policy.ts";

export {
  adviceMigrationsOf,
  annotateMigrationProgress,
  detectStackedMigrations,
  mineMigrations,
  parseGitMigrationLog,
  readMigrations,
  trackedModulesOf,
  tsAliasesOf,
} from "./migrations.ts";

export {
  extractImports,
  fileDelegatesToTarget,
  formatMigrationImport,
  inScope,
  isSameFolderBarrelCaller,
  isSameFolderFacadeCaller,
  isSameLogicalSymbol,
  lcaFolder,
  splitImport,
} from "./import-scan.ts";

export {
  MIRRORS_DIR,
  lastMirrors,
  orientMirrorText,
  recordMirrors,
  type RecordedMirrors,
} from "./recorded.ts";
