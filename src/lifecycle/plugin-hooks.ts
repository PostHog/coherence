/**
 * Runtime hook plugin resolution and session-scoped plugin warning deduplication.
 *
 * Extracted from `hook.ts` so plugin hook loading, timeout bounding, and
 * fail-loud warning deduplication live in one dedicated module shared by both
 * `contributes: { hooks: true }` plugins and custom engine hooks (`boundaries`).
 */

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileStemOf, writeAtomically } from "../core/index.ts";
import type { PluginHookContributor } from "../core/pure.ts";
import { DEFAULT_PLUGIN_TIMEOUT_MS, invokePlugin } from "../plugins/invoke.ts";
import { hookContributorPlugins } from "../plugins/languages.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { isHookEvent, TOOL_HOOKS, type HookEvent } from "./hook-events.ts";

const PLUGIN_WARN_DIR = join(".coherence", "cache", "plugin-warned");

/** One visible plugin failure warning with a stable, timestamp-free deduplication key. */
export interface PluginWarning {
  /** Deterministic key without variable durations/timestamps so repeat warnings on tool hooks deduplicate cleanly. */
  key: string;
  /** Human- and agent-readable failure description. */
  message: string;
}

function pluginWarnPath(root: string, session: string): string {
  return join(root, PLUGIN_WARN_DIR, `${fileStemOf(session)}.json`);
}

function loadPluginWarned(root: string, session: string): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(pluginWarnPath(root, session), "utf8")) as unknown;
    return Array.isArray(raw) ? new Set(raw.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

/**
 * Filter `warnings` against prior warnings delivered in this `(root, session)`
 * on tool hooks (`TOOL_HOOKS`), deduplicating by stable `key` (never by the
 * formatted text, which may carry variable millisecond counts). Non-tool hooks
 * or sessionless calls always emit every warning immediately.
 */
export function dedupePluginWarnings(
  root: string,
  event: HookEvent,
  session: string | undefined,
  warnings: readonly PluginWarning[],
): { text: string; commit: () => void } {
  if (warnings.length === 0) return { text: "", commit: () => {} };
  // Deduplicate within this batch first so two calls hitting the same broken provider emit one line.
  const unique: PluginWarning[] = [];
  const batchKeys = new Set<string>();
  for (const w of warnings) {
    if (batchKeys.has(w.key)) continue;
    batchKeys.add(w.key);
    unique.push(w);
  }
  if (!TOOL_HOOKS.has(event) || session === undefined) {
    return { text: unique.map((w) => w.message).join("\n"), commit: () => {} };
  }
  const prior = loadPluginWarned(root, session);
  const fresh = unique.filter((w) => !prior.has(w.key));
  if (fresh.length === 0) return { text: "", commit: () => {} };
  return {
    text: fresh.map((w) => w.message).join("\n"),
    commit: () => {
      try {
        const next = new Set(prior);
        for (const w of fresh) next.add(w.key);
        mkdirSync(join(root, PLUGIN_WARN_DIR), { recursive: true });
        writeAtomically(pluginWarnPath(root, session), JSON.stringify([...next].sort()));
      } catch {
        // Transient cache write failure never blocks a tool hook.
      }
    },
  };
}

/** Compute the bounded timeout for one plugin factory or callback inside a hook's shared deadline. */
export function boundedPluginTimeoutMs(deadlineAt?: number, perCapMs?: number): number {
  const cap =
    perCapMs !== undefined && perCapMs > 0
      ? Math.min(perCapMs, DEFAULT_PLUGIN_TIMEOUT_MS)
      : DEFAULT_PLUGIN_TIMEOUT_MS;
  if (deadlineAt === undefined) return cap;
  return Math.min(deadlineAt - Date.now(), cap);
}

/**
 * Resolve the active HookContributor list for `root`: when `explicit` is given,
 * run it as-is; otherwise register project plugins and append any configured
 * `contributes: { hooks: true }` plugin contributors.
 *
 * Strictly additive and namespaced (`plugin:<pluginName>:<id>`): a hook plugin
 * can NEVER replace, remove, or shadow a built-in contributor (enforcing or
 * otherwise), and receives a frozen snapshot of `defaults`. Each plugin's
 * module load and `hooks()` factory share the hook's single `deadlineAt` and
 * are capped at `DEFAULT_PLUGIN_TIMEOUT_MS` (3 s), so one hanging plugin cannot
 * stall tool calls. Failures surface visibly, deduplicated by stable key once
 * per session on tool hooks.
 */
export async function resolveActiveContributors<C extends { readonly id: string; readonly events: readonly HookEvent[] }>(
  root: string,
  event: HookEvent,
  session: string | undefined,
  defaults: readonly C[],
  makeFailureContributor: (event: HookEvent, advisory: string, commit?: () => void) => C,
  explicit?: readonly C[],
  deadlineAt?: number,
  perCapMs?: number,
): Promise<readonly C[]> {
  if (explicit !== undefined) return explicit;
  try {
    readEnforcementConfig(root);
  } catch {
    return defaults;
  }
  const plugins = hookContributorPlugins(root);
  if (plugins.length === 0) return defaults;
  const builtInIds = new Set(defaults.map((c) => c.id));
  const frozenDefaults = Object.freeze([...defaults]) as unknown as readonly PluginHookContributor[];
  const merged: C[] = [...defaults];
  const warnings: PluginWarning[] = [];
  for (const plugin of plugins) {
    const timeoutMs = boundedPluginTimeoutMs(deadlineAt, perCapMs);
    const result = await invokePlugin(
      plugin,
      (mod) => {
        if (typeof mod.hooks !== "function") throw new Error("module exports no hooks factory");
        const supplied = mod.hooks({ root, defaults: frozenDefaults });
        if (!Array.isArray(supplied)) throw new Error("hooks() must return an array of HookContributors");
        return supplied;
      },
      { timeoutMs },
    );
    if (!result.ok) {
      warnings.push({
        key: `hooks:${result.plugin}:factory:${result.timedOut === true ? "timeout" : "error"}`,
        message: `Hook plugin "${result.plugin}" failed: ${result.reason}`,
      });
      continue;
    }
    for (const item of result.value) {
      if (
        item === null ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        item.id === "" ||
        !Array.isArray(item.events) ||
        typeof item.run !== "function"
      ) {
        warnings.push({
          key: `hooks:${plugin.name}:invalid`,
          message: `Hook plugin "${plugin.name}" returned an invalid contributor (requires non-empty id, events, run)`,
        });
        continue;
      }
      if (builtInIds.has(item.id)) {
        warnings.push({
          key: `hooks:${plugin.name}:claim:${item.id}`,
          message: `Hook plugin "${plugin.name}" tried to claim built-in contributor id "${item.id}" — contributes.hooks is strictly additive and cannot replace built-in contributors`,
        });
        continue;
      }
      const badEvents = (item.events as readonly unknown[]).filter((e) => typeof e !== "string" || !isHookEvent(e));
      if (badEvents.length > 0) {
        warnings.push({
          key: `hooks:${plugin.name}:bad-events:${item.id}`,
          message: `Hook plugin "${plugin.name}" contributor "${item.id}" names unknown hook event(s): ${badEvents.join(", ")}`,
        });
        continue;
      }
      const contrib = {
        ...(item as unknown as C),
        id: `plugin:${plugin.name}:${item.id}`,
      };
      merged.push(contrib);
    }
  }
  if (warnings.length > 0) {
    const deduped = dedupePluginWarnings(root, event, session, warnings);
    if (deduped.text !== "") {
      merged.push(makeFailureContributor(event, deduped.text, deduped.commit));
    }
  }
  return merged;
}
