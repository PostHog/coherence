/**
 * Pure Layer 0 (`core`) interfaces for extensible Coherence providers and
 * contributors (`PLUGIN_API >= 6`):
 *   - Boundaries engine (`provides: { boundaries: true }` / `extends: "boundaries"`)
 *   - Hook middleware (`contributes: { hooks: true }`)
 *   - Advisory CI delta sections (`contributes: { ciDelta: true }`)
 *
 * Zero `node:*` imports so Layer 0 (`core/pure.ts`) stays browser-pure and
 * Layer 1 (`plugins/plugin.ts`) can reference these interfaces without reaching
 * upward into `engines` or `composers`.
 */

import type { HookEvent } from "./hook-events.ts";

/** What languages a boundary reading scanned and which declared languages it skipped. */
export interface BoundaryLanguagesRead {
  declared: string[];
  read: string[];
  unread: { language: string; because: string }[];
}

export type BoundaryFindingKind = "cycle" | "layer" | "surface";

export interface BoundaryFinding {
  kind: BoundaryFindingKind;
  /** Deterministic key for baselining: `<kind>:<fromFile>-><toFile>`. */
  key: string;
  fromFile: string;
  toFile: string;
  fromComponent: string;
  toComponent: string;
  /** Short factual description of the boundary crossed. */
  detail: string;
  /** Actionable steering advice shown at write time and in reports. */
  guidance: string;
  baselined?: boolean;
}

export interface ComponentCycle {
  components: string[];
  pairs: { fromComponent: string; toComponent: string; files: { from: string; to: string }[] }[];
}

export interface GravityWell {
  file: string;
  component: string;
  layer?: string;
  /** Distinct external components importing this file. */
  callers: string[];
  /** Number of external files importing this file. */
  externalFiles: number;
  /** Whether this file's component participates in a cycle with any caller. */
  inCycle: boolean;
}

export interface SplitCluster {
  component: string;
  files: number;
  modularity: number;
  clusters: { files: string[]; count: number }[];
}

export interface BoundaryBaselineSummary {
  id: string;
  baselined: number;
  gone?: number;
}

export interface BoundaryLayerDeclaration {
  name: string;
  allows: string[];
  meaning: string;
  line: number;
}

export interface BoundaryReport {
  root: string;
  languages: BoundaryLanguagesRead;
  components: { folder: string; name: string; layer?: string; exposes?: string[] }[];
  layers: BoundaryLayerDeclaration[];
  /** Computed component-level reliance map (folder -> imported component folders). */
  reliance: Record<string, string[]>;
  cycles: ComponentCycle[];
  findings: BoundaryFinding[];
  unbaselined: number;
  baseline?: BoundaryBaselineSummary;
  /** Non-exposed files imported by >= GRAVITY_WELL_FAN_IN other components. */
  gravityWells: GravityWell[];
  /** Large components holding multiple weakly-connected internal clusters. */
  splitClusters: SplitCluster[];
  /** Cross-component fan-out per file (distinct other components imported) for files importing >= 1 other component. */
  fileFanOut?: Record<string, number>;
}

export interface AnalyzeBoundariesOptions<M = unknown> {
  model?: M | undefined;
  /** Skip applying the journal baseline (e.g. when computing raw debt). */
  raw?: boolean;
  /** Refresh the on-disk hook cache after analyzing (default true). */
  writeCache?: boolean;
  /**
   * File content overrides relative to root (used to analyze another git revision
   * like a PR base without checking out a worktree): `string` supplies content for
   * an existing or deleted file; `null` omits a file that did not exist at that revision.
   */
  fileOverrides?: ReadonlyMap<string, string | null>;
}

export interface CachedHub {
  component: string;
  specFile?: string;
  /** Other component folders that import this file. */
  callers: string[];
  /** Representative external caller files (diverse across calling components, capped at 5). */
  callerFiles: string[];
  externalFiles: number;
  inCycle: boolean;
  /** True when this file is part of its component's declared `exposes:` surface. */
  isExposed?: boolean;
  /** True when this file's component lives in a declared bottom layer (`allows: []`). */
  isBottomLayer?: boolean;
}

export interface HubContextNudge {
  file: string;
  component: string;
  specFile?: string;
  callers: string[];
  callerFiles: string[];
  externalFiles: number;
  inCycle: boolean;
  /** True when the incoming edit removes or renames an existing exported declaration on a clean facade hub. */
  breakingExport?: boolean;
}

export interface BoundaryCache {
  version: number;
  stamp: string;
  languages: string[];
  testFolders: string[];
  layers: Record<string, string[]>;
  components: { folder: string; name: string; layer?: string; exposes?: string[] }[];
  componentImports: Record<string, string[]>;
  baseline: string[];
  cycles?: number;
  unbaselined?: number;
  gravityWells?: number;
  /** High-fan-in hub files for pre-edit context nudges. */
  hubs?: Record<string, CachedHub>;
}

export interface WriteInput {
  file: string;
  text: string;
  /** File text before the write (for PreToolUse), so we only check imports present in `text`. */
  existing?: string;
}

/** Before/after integer count for a coherence delta metric. */
export interface MetricDelta {
  before: number;
  after: number;
}

/** Production file that grew substantially past the file-bloat ceiling. */
export interface FileBloatDelta {
  file: string;
  beforeLines: number;
  afterLines: number;
}

/** Production file that added multiple mutable module-level state bindings. */
export interface ModuleStateDelta {
  file: string;
  beforeStores: number;
  afterStores: number;
  addedNames: string[];
}

/** Direction-of-travel delta for component boundaries between `base` and the current tree. */
export interface BoundaryDelta {
  base: string;
  findings: MetricDelta;
  cycles: MetricDelta;
  gravityWells: MetricDelta;
  /** Largest cross-component fan-out increase among non-composer changed files (present when fan-out increased to >= GRAVITY_WELL_FAN_IN). */
  maxFanOutIncrease?: { file: string; before: number; after: number };
  /** Production files that grew substantially past the single-file bloat ceiling (advisory). */
  fileBloat?: FileBloatDelta[];
  /** Production files that added multiple new mutable module-level state stores (advisory). */
  moduleStateGrowth?: ModuleStateDelta[];
}

/** Input passed to a BoundariesProvider's pre-edit hub context check. */
export interface HubContextInput {
  root: string;
  files: readonly string[];
  readFiles: ReadonlySet<string>;
  cache: BoundaryCache | undefined;
  alreadyNudged?: ReadonlySet<string>;
  breakingExportFiles?: ReadonlySet<string>;
}

/** Options passed to a BoundariesProvider's delta computation. */
export interface BoundaryDeltaOptions<M = unknown> {
  model?: M;
  headReport?: BoundaryReport;
  raw?: boolean;
}

/**
 * A Boundaries engine provider (`provides: { boundaries: true }` or `extends: "boundaries"`).
 * Plugins can wrap (`extends: "boundaries"`) or replace (`provides: { boundaries: true }`)
 * full boundary analysis, write-time boundary checks, pre-edit hub nudges, and PR boundary deltas.
 */
export interface BoundariesProvider {
  analyze(root: string, options?: AnalyzeBoundariesOptions): BoundaryReport;
  checkWrites?(root: string, writes: readonly WriteInput[], cache?: BoundaryCache): BoundaryFinding[];
  checkHubContext?(input: HubContextInput): HubContextNudge[];
  computeDelta?(root: string, base: string, changedFiles: readonly string[], options?: BoundaryDeltaOptions): BoundaryDelta | undefined;
}

/** Context handed to a Boundaries plugin's `boundaries` factory. */
export interface BoundariesContext {
  root: string;
  /** Inner provider when wrapping (`extends: "boundaries"`) or delegating from the bundled default. */
  base?: BoundariesProvider;
}

/** Hook event name a plugin hook contributor subscribes to (exact `HookEvent` union from `HOOK_EVENTS`). */
export type PluginHookEvent = HookEvent;

export interface PluginHookWrite {
  file: string;
  text: string;
}

export interface PluginHookResult {
  context?: string;
  refuse?: string;
  advisory?: string;
  blockStop?: boolean;
  commit?: () => void;
  commitAlways?: boolean;
}

export interface PluginHookContext {
  readonly event: PluginHookEvent;
  readonly root: string;
  readonly host: string;
  readonly given: string;
  readonly session: string | undefined;
  readonly input: Record<string, unknown>;
  readonly startedAt: number;
  readonly writtenFiles: readonly string[];
  readonly writtenTexts: readonly PluginHookWrite[];
  readonly signal: AbortSignal;
  changed(): Promise<{ files: string[]; failure?: string }>;
  cli(): Promise<string>;
  hasContributor(id: string): boolean;
}

/** A hook contributor returned by a plugin declaring `contributes: { hooks: true }`. */
export interface PluginHookContributor {
  readonly id: string;
  readonly events: readonly PluginHookEvent[];
  readonly priority?: Partial<Record<PluginHookEvent, number>>;
  readonly enforces?: boolean;
  run(ctx: PluginHookContext): Promise<PluginHookResult | undefined> | PluginHookResult | undefined;
}

/** Context handed to a plugin's `hooks` factory (`contributes: { hooks: true }`). */
export interface HooksPluginContext {
  root: string;
  /** Frozen read-only snapshot of built-in hook contributors for inspection; `contributes.hooks` is strictly additive and cannot replace or modify defaults. */
  defaults: readonly PluginHookContributor[];
}

/** Context handed to a plugin's `ciDelta` contributor (`contributes: { ciDelta: true }`). */
export interface CiDeltaContext {
  root: string;
  base: string;
  changedFiles: readonly string[];
  projectName: string;
}

/** Plugin callback contributing advisory Markdown bullet lines under `Coherence delta` in CI reports. */
export type CiDeltaContributor = (context: CiDeltaContext) => Promise<readonly string[]> | readonly string[];
