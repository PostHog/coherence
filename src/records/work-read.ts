/**
 * Read-only work-order loading and binding inference.
 *
 * Writing (`appendWork`) remains in `src/journal/work.ts` behind its
 * `writeWork` chokepoint.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JournalError, SESSION_TOKEN, sessionRefusal } from "../core/index.ts";
import { storeLines } from "./append.ts";
import { isWorkKind, parseStamped, type WorkRecord } from "./record-types.ts";
import { isStoreFile, storeDir } from "./stores.ts";
import { describeBinding, foldOrders, isTerminal, ownedIn, type LoadedWork, type WorkBinding, type WorkDamaged, type WorkOrder } from "./work-types.ts";

export { describeBinding, foldOrders, isTerminal, ownedIn, SESSION_TOKEN, type LoadedWork, type WorkBinding, type WorkDamaged, type WorkOrder };

export const WORK_DIR = storeDir("work");

export function workDir(cwd: string): string {
  return join(cwd, WORK_DIR);
}

export function workFile(cwd: string, session: string): string {
  if (!SESSION_TOKEN.test(session)) {
    throw new JournalError(sessionRefusal(session));
  }
  return join(workDir(cwd), `${session}.jsonl`);
}

function compareWork(a: WorkRecord, b: WorkRecord): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function loadWork(cwd: string): LoadedWork {
  const dir = workDir(cwd);
  const loaded: LoadedWork = { records: [], damaged: [] };
  if (!existsSync(dir)) return loaded;
  const seen = new Set<string>();
  for (const name of readdirSync(dir).filter(isStoreFile).sort()) {
    for (const { line, number } of storeLines(readFileSync(join(dir, name), "utf8"), seen)) {
      const verdict = parseWorkLine(line);
      if (typeof verdict === "string") loaded.damaged.push({ file: join(WORK_DIR, name), line: number, reason: verdict });
      else loaded.records.push(verdict);
    }
  }
  loaded.records.sort(compareWork);
  return loaded;
}

function parseWorkLine(line: string): WorkRecord | string {
  return parseStamped<WorkRecord>(line, isWorkKind);
}

export function loadOrders(cwd: string): WorkOrder[] {
  return foldOrders(loadWork(cwd));
}

/**
 * The binding a record written by `session` carries. With `given` (a --work
 * flag) the order must exist. Without it: the one active order the session
 * owns, or nothing, with the reason in the record.
 */
export function workBinding(cwd: string, session: string, given?: string): WorkBinding {
  const orders = loadOrders(cwd);
  if (given !== undefined) {
    if (!orders.some((order) => order.id === given)) throw new JournalError(`--work ${given}: no work order with that id`);
    return { work: given, binding: "flag" };
  }
  const active = ownedIn(orders, session, "active");
  if (active.length === 1) return { work: active[0]!.id, binding: "inferred: the one active order this session owns" };
  if (active.length === 0) return { binding: "none: this session owns no active work order" };
  return { binding: `none: this session owns ${active.length} active work orders (${active.map((o) => o.id).join(", ")}); pass --work <id>` };
}
