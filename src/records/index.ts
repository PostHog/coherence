/**
 * Layer 1 (`substrate`) read-only public surface for Coherence's sharded
 * record stores, loaders, project enforcement config, peer readings, run
 * index, kept-parse cache, and transient hook/trace readers.
 *
 * - Browser-safe pure types and folding helpers live in `src/records/pure.ts`
 *   (zero `node:*` imports).
 * - Low-level store write primitives (`appendWhole`, `shardFor`,
 *   `noteRunAppend`, `noteSitesAppend`, `compactRecord`, `sitesUpdates`,
 *   `keepSaid`) live on the restricted `src/records/write.ts` surface, imported
 *   only by the chokepointed writers (`src/journal/store.ts`,
 *   `src/journal/work.ts`, `src/enforcement/record.ts`, `src/lifecycle/hook.ts`).
 * - Write chokepoints (`appendRecord`, `appendWork`, `appendRun`, `journalDir`,
 *   `recordId`) stay in `src/journal/` and `src/enforcement/`.
 */

export * from "./pure.ts";
export * from "./stores.ts";
export { storeLines } from "./append.ts";
export * from "./worktree-index.ts";
export * from "./commits.ts";
export * from "./branches.ts";
export * from "./journal-read.ts";
export {
  WORK_DIR,
  workDir,
  workFile,
  loadWork,
  loadOrders,
  workBinding,
} from "./work-read.ts";
export {
  declaredClasses,
  declaredFamilies,
  defectFloor,
  defectFloorLines,
  defectStates,
  originFields,
  type DefectFloor,
  type GuardStanding,
} from "./defects.ts";
export * from "./code-fingerprint.ts";
export * from "./kept-parse.ts";
export {
  defaultPeerEnv,
  peerEnvironment,
  peerReadingText,
  readPeerFiles,
  readPeers,
  parsePeerFile,
  type Peer,
  type PeerFile,
} from "./peers.ts";
export * from "./config.ts";
export {
  HANDED_ON_REASON,
  SERVER_STARTING_REASON,
  STILL_LOADING_REASON,
  RunIndexUnavailable,
  heldSites,
  latestSeeing,
  runFileIdentity,
  type HeldSites,
  type Seeing,
} from "./run-index.ts";
export {
  RUNS_DIR,
  runsDir,
  machineLoad,
  sitesHash,
  loadRuns,
} from "./run-read.ts";
export {
  HOOK_SAID_DIR,
  SAID_KEPT,
  readAllSaid,
  readSaid,
  saidIn,
  toolOf,
} from "./hook-said.ts";
export * from "./trace-read.ts";
