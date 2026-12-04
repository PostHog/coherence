/**
 * Restricted Layer 1 (`substrate`) store-writing primitives.
 *
 * Kept off the read-only `src/records/index.ts` surface so ordinary readers
 * cannot accidentally bypass the write chokepoints in `src/journal/store.ts`
 * (`appendRecord`), `src/journal/work.ts` (`appendWork`), and
 * `src/enforcement/record.ts` (`appendRun`).
 *
 * `src/records/records.test.ts` holds every production module in `src/` to an
 * explicit caller allowlist for `src/records/write.ts`.
 */

export { appendWhole } from "./append.ts";
export { PACKED_BY_DEFAULT, SHARD_LIMIT_BYTES, packedWriting, shardFor, type Shard } from "./shards.ts";
export { noteRunAppend, noteSitesAppend, type HeldSites } from "./run-index.ts";
export { compactRecord, sitesUpdates } from "./run-read.ts";
export { keepSaid } from "./hook-said.ts";
