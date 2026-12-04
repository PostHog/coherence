/**
 * Node headless engine surface of Layer 2 Structure (`src/structure/`):
 * component interface analysis, kept-answer caching, shared worktree storage,
 * entrance detection and ranking, undeclared-entrance reporting, background
 * structure refresh slots, and prefilter equivalence verification.
 *
 * Browser-bundled callers must import from `src/structure/pure.ts` instead.
 */

export type {
  EntranceComponentSpec,
  EntranceGuard,
  EntranceResolution,
  InterfacePartial,
  InterfaceReading,
  InterfaceSymbol,
  InterfaceUnanswered,
  KeptReport,
  ReachReference,
  ScopedReading,
} from "./types.ts";

export {
  BUDGET_FLAGS,
  BUDGET_FLAG_NAMES,
  boundsOf,
  budgetFlags,
  callArguments,
  detectedEntrances,
  interfaceAdapter,
  interfaceBounds,
  isTypeDeclaration,
  languageServerMemory,
  readComponentInterfaces,
  readingAdapters,
  readsOwnBounds,
  switchesOff,
  withinBounds,
  type InterfaceBudget,
  type InterfaceFacts,
  type InterfaceReadings,
  type ReadOptions,
  type ReadingAdapters,
} from "./component-interfaces.ts";

export {
  FIRST_RANKED,
  rankEntrances,
  rankWords,
  type RankedEntrance,
  type SkippedGroup,
} from "./entrance-rank.ts";

export { adapterCode, identifierTokens, keptLine } from "./kept-answers.ts";

export { sharedStructureDir, type SharedStructure } from "./shared-structure.ts";

export {
  busiestFolder,
  orientUndeclaredText,
  rankNow,
  regulateUndeclaredText,
  rulesText,
  undeclaredNow,
  undeclaredOf,
  type Undeclared,
} from "./undeclared.ts";
