/**
 * Pluggable hook middleware pipeline (internal `src/lifecycle/contributors.ts`).
 *
 * Production `runHook` executes `DEFAULT_CONTRIBUTORS` through this exact
 * pipeline. External agent hosts and adopters can compose a subset of the
 * built-in contributors (for example, component boundaries + Mirrors
 * write-time advice alone) or register custom project-specific contributors
 * alongside `DEFAULT_CONTRIBUTORS` via `createHookRunner`.
 *
 * `createHookRunner` delegates directly to `runHook` with `options.contributors`,
 * so root confinement (`OUTSIDE_ROOT_EXIT`), work metering (`openWork`),
 * commit-after-write semantics, hook voice, `Stop` deduplication/carry-over,
 * and `SubagentStop` refusal (`REFUSE_EXIT`) stay chokepointed in one place.
 */

export {
  DEFAULT_CONTRIBUTORS,
  HOOK_EVENTS,
  boundariesContributor,
  createHookRunner,
  isHookEvent,
  lexiconCheckContributor,
  mirrorsAdviceContributor,
  readStdinJson,
  runHook,
  specAtEditContributor,
  type ChangedFiles,
  type ContributorContext,
  type ContributorResult,
  type ContributorWrite,
  type HookContributor,
  type HookEvent,
  type HookInput,
  type HookOptions,
  type HookResult,
  type HookRunner,
} from "./hook.ts";
