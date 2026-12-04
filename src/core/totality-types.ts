/**
 * Pure totality-report shapes and title-matching helpers shared across
 * `src/observation`, `src/enforcement`, and `src/economy` without cycles.
 * Zero `node:*` imports.
 */

export interface AssertionResult {
  ancestorTitles?: string[];
  title?: string;
  fullName?: string;
  status?: string;
  /** Jest's field: for a failure, the message and stack the runner reported. */
  failureMessages?: string[];
  /** Jest's field: how long the test ran, in milliseconds. */
  duration?: number;
}

export interface JsonReport {
  /** The test file, where the runner names it (jest, vitest, and the node:test reporter do). */
  testResults?: { name?: string; assertionResults?: AssertionResult[] }[];
}

/** The one invocation, as spawned. */
export interface CommandSpec {
  command: string;
  args: string[];
  shell: boolean;
  /** Variables added to the environment the runner inherits. */
  env?: Record<string, string>;
}

/**
 * An observed pass (src/observation) rides the same invocation: it may add
 * coverage flags and environment to the one command, and it is handed the
 * parsed report before the report is removed. It never adds an invocation.
 */
export interface BatchObserver {
  wrap(spec: CommandSpec): CommandSpec;
  /** The report the runner wrote, parsed; undefined when none was written or it did not parse. */
  report(report: JsonReport | undefined): void;
}

/** A test title as a runner name filter: every regex metacharacter escaped, so a title with parentheses selects itself and nothing else. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether a reported test belongs to the test a `via` value names, by exact
 * title: the value is the test's own title, one of the titles above it, or its
 * full name. A substring mapping let a bullet's verdict come from a different
 * test whose title merely contained its name, which is the whole mapping the
 * batched pass rests on.
 *
 * The one stated fallback is a runner that truncates titles in its report: a
 * reported title ending in an ellipsis matches the via it is a prefix of, and
 * nothing else. Nothing else falls back.
 */
export function belongsTo(result: AssertionResult, via: string): boolean {
  if (result.title === via || result.fullName === via) return true;
  if (result.ancestorTitles?.includes(via) === true) return true;
  if (caseOf(result.title, via)) return true;
  return truncatedTo(result.title, via) || truncatedTo(result.fullName, via);
}

/** One case of a parametrized test, as pytest names it: the via, then its parameters in brackets (test_x[a-b]); never test_x_other. */
function caseOf(reported: string | undefined, via: string): boolean {
  return reported !== undefined && reported.length > via.length + 1 && reported.startsWith(`${via}[`) && reported.endsWith("]");
}

/** A title the runner cut short: the ellipsis it ends with, and the rest a prefix of the via. */
function truncatedTo(reported: string | undefined, via: string): boolean {
  if (reported === undefined) return false;
  const cut = /^(.+?)(?:\.\.\.|…)$/.exec(reported);
  return cut !== null && via.startsWith(cut[1]!) && cut[1]!.length < via.length;
}
