/**
 * The work store writer (`appendWork`, behind `protects: appendWork` /
 * `chokepoint: writeWork`) plus re-exports of the read-only work loaders and
 * binding inference from `src/records/index.ts`.
 */

import { mkdirSync } from "node:fs";
import { SESSION_TOKEN } from "../core/index.ts";
import {
  describeBinding,
  foldOrders,
  isTerminal,
  loadOrders,
  loadWork,
  ownedIn,
  WORK_DIR,
  workBinding,
  workDir,
  workFile,
  type LoadedWork,
  type WorkBinding,
  type WorkDamaged,
  type WorkOrder,
  type WorkRecord,
} from "../records/index.ts";
import { appendWhole, shardFor } from "../records/write.ts";

export {
  describeBinding,
  foldOrders,
  isTerminal,
  loadOrders,
  loadWork,
  ownedIn,
  SESSION_TOKEN,
  WORK_DIR,
  workBinding,
  workDir,
  workFile,
  type LoadedWork,
  type WorkBinding,
  type WorkDamaged,
  type WorkOrder,
};

/** Append one work record to the session's shard (shards.ts); the file and directory are created on first write. Returns the shard's path. */
export function appendWork(cwd: string, record: WorkRecord): string {
  workFile(cwd, record.session);
  mkdirSync(workDir(cwd), { recursive: true });
  const shard = shardFor(cwd, "work", record.session);
  appendWhole(shard.file, `${JSON.stringify(record)}\n`);
  shard.kept();
  return shard.file;
}
