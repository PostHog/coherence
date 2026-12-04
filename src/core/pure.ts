/**
 * Layer 0 (`core`) pure surface: zero-`node:*`, zero-side-effect utilities and
 * types safe for browser bundles and lightweight paths that must not trigger
 * `work-meter.ts` or Node built-ins on import.
 */

export type { Io } from "./io.ts";
export { perProcess, forgetPerProcess } from "./process-caches.ts";
export { CONFIG_FILE, CONFIG_NAME, CONFIG_NAME_FORM, PACKAGE_NAME } from "./config-name.ts";
export { LOCKFILES, type PackageManager } from "./lockfiles.ts";
export { HOSTS, HOST_TITLE, HOST_FOLDER, SETTINGS_FILE, LOCAL_SETTINGS_FILE, isHost, type Host } from "./hosts.ts";
export {
  WRITERS,
  READERS,
  CLAUDE_WRITER_MATCHER,
  ANTIGRAVITY_WRITER_MATCHER,
  ANTIGRAVITY_TRACED_MATCHER,
  writerNaming,
  readerNaming,
  namesWrittenFiles,
  matcherCovers,
  writersUnmatched,
  writtenTexts,
  type Naming,
  type ToolEvent,
} from "./host-tools.ts";
export { registerDefectObserver, notifyDefectRecorded, type DefectObserver } from "./defect-observer.ts";
export { readOwners, ScaffoldError } from "./scaffold-helpers.ts";
export type {
  ImportTarget,
  SourceSyntax,
  Verdict,
  TotalityResult,
  Literal,
  Declares,
  Exposure,
  BoundaryModule,
  BoundarySource,
} from "./types.ts";
export type {
  Form,
  MirrorVerdict,
  SetRef,
  Missed,
  MirrorHistory,
  Finding,
  Group,
  MigrationArrow,
  EffectSite,
  EffectWrapper,
  EffectMotif,
  RestatementConfig,
  ConfigExclusionKey,
  DerivedExclusionKey,
  ExclusionKey,
  Exclusion,
  RestatementKind,
  RestatementSite,
  Restatement,
  Home,
  AdviceRule,
  AdviceUniverseKind,
  AdviceUniverse,
  AdviceBoundaries,
  AdviceIndex,
  MirrorReading,
  AdviceClass,
  AdviceTuning,
  Advice,
  FunctionEffects,
  ValueSite,
  EqualsChainSite,
  Shape,
  ParserSite,
  MirrorOptions,
  MirrorSetCandidate,
  MirrorModuleImport,
  MirrorFileInput,
  FileMirrorFacts,
  MirrorExtractor,
  AdviceListMatch,
  AdviceOverlayHomes,
  MirrorAdviceSyntax,
  MirrorAdviceInput,
  MirrorsProvider,
  MirrorsContext,
} from "./mirror-types.ts";
