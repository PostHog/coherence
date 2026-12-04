/**
 * Layer 1 (`substrate`) public surface for Coherence's sharded append-only
 * record stores, read-only loaders, project enforcement config, peer readings,
 * run index, kept-parse cache, and transient hook/trace readers.
 *
 * Browser-safe pure types and folding helpers live in `src/records/pure.ts`
 * (zero `node:*` imports). Write chokepoints (`appendRecord`, `appendWork`,
 * `appendRun`, `journalDir`, `recordId`) stay in `src/journal/` and
 * `src/enforcement/` and are intentionally never exported here.
 */

export * from "./pure.ts";
export * from "./stores.ts";
export * from "./append.ts";
export * from "./shards.ts";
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
  noteRunAppend,
  noteSitesAppend,
  runFileIdentity,
  type HeldSites,
  type Seeing,
} from "./run-index.ts";
export {
  RUNS_DIR,
  runsDir,
  machineLoad,
  sitesHash,
  compactRecord,
  sitesUpdates,
  loadRuns,
} from "./run-read.ts";
export * from "./hook-said.ts";
export * from "./trace-read.ts";
