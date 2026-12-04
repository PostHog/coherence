/**
 * Pluggable hook middleware pipeline (internal `src/lifecycle/contributors.ts`).
 *
 * Lets an external agent host or adopter compose a subset of Coherence's
 * lifecycle checks (for example, component boundaries + Mirrors write-time
 * advice alone) or register custom project-specific contributors without
 * forking `hook.ts`.
 *
 * `createHookRunner` delegates directly to `runHook` with `options.contributors`,
 * so root confinement (`OUTSIDE_ROOT_EXIT`), work metering (`openWork`),
 * commit-after-write semantics, hook voice, and `SubagentStop` refusal
 * (`REFUSE_EXIT`) stay chokepointed in one place.
 */

import type { Unable } from "../journal/record.ts";
import { startParsers } from "../plugins/syntax-trees.ts";
import { TOOL_HOOKS } from "./hook-events.ts";
import { writerNaming } from "./host-tools.ts";
import {
  HOOK_EVENTS,
  adviceAfterShell,
  adviceBeforeWrite,
  boundaryAfterWrite,
  boundaryBeforeWrite,
  boundaryBlock,
  boundaryStopText,
  checkChanged,
  cliName,
  foldAfterWrite,
  isHookEvent,
  lexiconStopText,
  readStdinJson,
  runHook,
  seedBoundaryCache,
  type ChangedFiles,
  type HookEvent,
  type HookInput,
  type HookOptions,
  type HookResult,
} from "./hook.ts";

export {
  HOOK_EVENTS,
  isHookEvent,
  readStdinJson,
  runHook,
  type ChangedFiles,
  type HookEvent,
  type HookInput,
  type HookOptions,
  type HookResult,
};

/** One candidate file write resolved relative to the project root. */
export interface ContributorWrite {
  file: string;
  text: string;
}

/** Context handed to each matching `HookContributor` during a hook event. */
export interface ContributorContext {
  event: HookEvent;
  root: string;
  host: string;
  session: string | undefined;
  input: HookInput;
  writtenFiles: readonly string[];
  writtenTexts: readonly ContributorWrite[];
  /** Memoized git working-tree change listing (shared across contributors in one hook invocation). */
  changed: () => Promise<ChangedFiles>;
  /** Memoized `unable` records for this session (shared across contributors in one hook invocation). */
  walls: () => readonly Unable[];
}

/** What a contributor emits for a hook event. */
export interface ContributorResult {
  /** Injected into `hookSpecificOutput.additionalContext` (or Stop `systemMessage` shown to the user). */
  context?: string | undefined;
  /** Advisory report line (never refuses a stop). */
  advisory?: string | undefined;
  /** Refusal reason (exits 2 on `SubagentStop` when `!input.stop_hook_active`, advisory otherwise). */
  refuse?: string | undefined;
  /** State advance executed only after stdout has been written to the host. */
  commit?: (() => void) | undefined;
}

/** One composable hook participant. */
export interface HookContributor {
  readonly id: string;
  readonly events: readonly HookEvent[];
  run(ctx: ContributorContext): Promise<ContributorResult | void> | ContributorResult | void;
}

/** Function returned by `createHookRunner`. */
export type HookRunner = (
  event: HookEvent,
  input: HookInput,
  root: string,
  options?: Omit<HookOptions, "contributors">,
) => Promise<HookResult>;

/**
 * Create a hook runner that executes ONLY the supplied `contributors` in order.
 * Delegates through `runHook` so root confinement, work metering, hook voice,
 * commit-after-write, and SubagentStop refusal remain intact.
 */
export function createHookRunner(contributors: readonly HookContributor[]): HookRunner {
  const list = [...contributors];
  return (event, input, root, options = {}) => runHook(event, input, root, { ...options, contributors: list });
}

const TOOL_EVENT_LIST: readonly HookEvent[] = [...TOOL_HOOKS] as HookEvent[];

/**
 * Component boundary contributor:
 * - `SessionStart`: seeds the boundary hook cache and emits declared layer/surface summary.
 * - `PreToolUse`: flags incoming imports violating cycles, layers, or `exposes:`.
 * - `PostToolUse`: re-checks written files on disk and invalidates cache on spec/config edits.
 * - `Stop` / `SubagentStop`: checks changed files via `analyzeBoundaries` and refuses unbaselined violations on `SubagentStop`.
 */
export const boundariesContributor: HookContributor = {
  id: "boundaries",
  events: ["SessionStart", ...TOOL_EVENT_LIST, "Stop", "SubagentStop"],
  async run(ctx) {
    if (ctx.event === "SessionStart") {
      await startParsers();
      await seedBoundaryCache(ctx.root);
      const context = await boundaryBlock(ctx.root);
      return context === "" ? undefined : { context };
    }
    if (ctx.event === "PreToolUse") {
      if (ctx.writtenFiles.length === 0 && ctx.writtenTexts.length === 0) return;
      const context = await boundaryBeforeWrite(ctx.root, ctx.input, ctx.host);
      return context === "" ? undefined : { context };
    }
    if (ctx.event === "PostToolUse") {
      if (ctx.writtenFiles.length === 0) return;
      const context = await boundaryAfterWrite(ctx.root, ctx.writtenFiles);
      return context === "" ? undefined : { context };
    }
    const parsers = startParsers();
    const changed = await ctx.changed();
    if (changed.failure !== undefined) {
      return { advisory: `Changed files: not known (${changed.failure}); the boundary check ran over nothing` };
    }
    await parsers;
    const boundary = await boundaryStopText(ctx.root, changed.files, ctx.walls());
    if (boundary.text === "") return;
    const formatted = `Boundaries:\n${boundary.text}`;
    return boundary.owed > 0 ? { refuse: formatted } : { advisory: formatted };
  },
};

/**
 * Mirrors write-time advice contributor (always advisory, zero parser startup):
 * - `PreToolUse`: looks incoming writes up against `.coherence/mirrors/advice.json`.
 * - `PostToolUse`: folds written homes into the session overlay (or advises after shell writes).
 * - `Stop` / `SubagentStop`: summarizes facts written more than once and tuning proposals.
 */
export const mirrorsAdviceContributor: HookContributor = {
  id: "mirrors-advice",
  events: [...TOOL_EVENT_LIST, "Stop", "SubagentStop"],
  async run(ctx) {
    if (ctx.event === "PreToolUse") {
      if (ctx.writtenFiles.length === 0 && ctx.writtenTexts.length === 0) return;
      const advised = await adviceBeforeWrite(ctx.root, ctx.session, ctx.input, ctx.host);
      return advised.text === "" ? undefined : { context: advised.text, commit: advised.commit };
    }
    if (ctx.event === "PostToolUse") {
      if (writerNaming(ctx.input.tool_name) === "command") {
        const advised = await adviceAfterShell(ctx.root, ctx.session);
        return advised.text === "" ? undefined : { context: advised.text, commit: advised.commit };
      }
      if (ctx.writtenFiles.length > 0) await foldAfterWrite(ctx.root, ctx.session, ctx.writtenFiles);
      return;
    }
    if (ctx.session === undefined) return;
    const { adviceStopText } = await import("../readings/mirrors/advice.ts");
    const advisory = adviceStopText(ctx.root, ctx.session);
    return advisory === "" ? undefined : { advisory };
  },
};

/**
 * Lexicon check contributor:
 * - `Stop` / `SubagentStop`: checks changed files for rejected names and unknown nouns;
 *   unexcused rejected names refuse `SubagentStop`.
 */
export const lexiconCheckContributor: HookContributor = {
  id: "lexicon-check",
  events: ["Stop", "SubagentStop"],
  async run(ctx) {
    const changed = await ctx.changed();
    if (changed.failure !== undefined) {
      return { advisory: `Changed files: not known (${changed.failure}); the lexicon check ran over nothing` };
    }
    const report = await checkChanged(ctx.root, changed.files);
    const lexicon = await lexiconStopText(report, ctx.walls());
    if (lexicon.text === "") return;
    const formatted = `Lexicon check:\n${lexicon.text}`;
    return lexicon.owed > 0 ? { refuse: formatted } : { advisory: formatted };
  },
};

/**
 * Spec-at-edit contributor:
 * - `PostToolUse`: re-parses written `.spec.md` / `.practice.md` files alone and reports
 *   problems immediately.
 */
export const specAtEditContributor: HookContributor = {
  id: "spec-at-edit",
  events: ["PostToolUse"],
  async run(ctx) {
    if (ctx.writtenFiles.length === 0) return;
    const { specAlarm } = await import("./spec-at-edit.ts");
    const alarm = specAlarm(ctx.root, ctx.writtenFiles, ctx.session, await cliName(ctx.root));
    if (alarm.text === "") {
      alarm.commit();
      return;
    }
    return { context: alarm.text, commit: alarm.commit };
  },
};

/** The built-in standalone contributors, in default execution order. */
export const DEFAULT_CONTRIBUTORS: readonly HookContributor[] = [
  boundariesContributor,
  mirrorsAdviceContributor,
  lexiconCheckContributor,
  specAtEditContributor,
];
