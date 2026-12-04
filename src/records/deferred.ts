/**
 * Shared warm-server deferral constants and predicate, browser-safe (no Node
 * imports) so both the core run store / run index and the Scope web view agree
 * on which run entries are deferred warm-up checks.
 */

/** Why an edit that found no loaded server put its check off: one is starting, and this turn's stop makes the check. */
export const SERVER_STARTING_REASON = "no language server was loaded for this project, so one is starting now; this turn's stop checks this edit";
/** Why a stop that found a server still loading put its check off to the next stop. */
export const STILL_LOADING_REASON = "the language server is still loading; the next stop checks these edits";
/** Why a subagent stop that found a server still loading handed its check to the coordinator's next stop. */
export const HANDED_ON_REASON = "the language server is still loading; the coordinator's next stop checks these edits";

const LEGACY_DEFERRED_REASONS = [SERVER_STARTING_REASON, STILL_LOADING_REASON, HANDED_ON_REASON] as const;

/**
 * Whether a run entry is a deferred check waiting on a warm language server to
 * finish loading: either marked `deferred: true` explicitly by the hook, or a
 * legacy ungraded `not run` entry from before `deferred` existed whose reason
 * carries one of the shared warm-up deferral messages. A deferred entry is kept
 * in the run store so unchecked edits are never silent, without overwriting the
 * enforcement's prior verdict or demoting a witnessed invariant. Real failures
 * (`none could be started`, ambiguous declarations, missing binaries, or any
 * graded run) return false.
 */
export function isDeferredEntry(entry: { deferred?: boolean; verdict?: string; ungraded?: boolean; reason?: string }): boolean {
  if (entry.deferred === true) return true;
  if (entry.verdict !== "not run" || entry.ungraded !== true || typeof entry.reason !== "string") return false;
  return LEGACY_DEFERRED_REASONS.some((reason) => entry.reason!.includes(reason));
}
