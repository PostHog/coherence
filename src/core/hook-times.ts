/**
 * Hook latency record shape and JSONL parser shared by the lifecycle hooks
 * (which write `.coherence/hook-times/<session>.jsonl`) and the journal
 * convergence reading (which aggregates hook latency across versions).
 */

import { join } from "node:path";

/** Not .coherence/hooks, which holds the project's own hook voice and is committed; these are regenerated. */
export const HOOK_TIMES_DIR = join(".coherence", "hook-times");

export interface HookTime {
  at: string;
  event: string;
  ms: number;
  /** The Coherence version that answered; absent on records kept before it was written, read as unknown. */
  version?: string;
}

export function parseHookTimes(text: string): HookTime[] {
  return text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line) as Partial<HookTime>;
      return typeof value.at === "string" && typeof value.event === "string" && typeof value.ms === "number" ? [value as HookTime] : [];
    } catch {
      return [];
    }
  });
}
