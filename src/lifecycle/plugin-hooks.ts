/**
 * Runtime hook plugin resolution and session-scoped plugin warning deduplication.
 *
 * Project plugins declaring `contributes: { hooks: true }` are loaded and
 * executed inside an isolated `node:worker_threads` sandbox (`plugin-runner.ts`)
 * so even a synchronous infinite loop (`while (true) {}`) at module load, in
 * `hooks()`, in `contributor.run()`, or in `commit()` is terminated immediately
 * when its timeout elapses and can never hang a hook.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileStemOf, writeAtomically } from "../core/index.ts";
import { DEFAULT_PLUGIN_TIMEOUT_MS } from "../plugins/invoke.ts";
import { hookContributorPlugins } from "../plugins/languages.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { TOOL_HOOKS, type HookEvent } from "./hook-events.ts";
import { activeWorkerPlugins, callPluginWorker, runWorkerCommitSync } from "./plugin-runner.ts";
import type { DefaultContributorSummary, LoadedHookContributorMeta, SerializedHookResult } from "./plugin-worker.ts";

const PLUGIN_WARN_DIR = join(".coherence", "cache", "plugin-warned");

/** One visible plugin failure warning with a stable, timestamp-free deduplication key. */
export interface PluginWarning {
  /** Deterministic key without variable durations/timestamps so repeat warnings on tool hooks deduplicate cleanly. */
  key: string;
  /** Human- and agent-readable failure description. */
  message: string;
}

/** Structural subset of `ContributorContext` needed to bridge a worker-isolated plugin hook contributor. */
export interface BridgeableContributorContext {
  event: HookEvent;
  root: string;
  host: string;
  given: string;
  session: string | undefined;
  input: Record<string, unknown>;
  startedAt: number;
  deadlineAt?: number | undefined;
  options: { contributorTimeoutMs?: number | undefined };
  writtenFiles: readonly string[];
  readonly writtenTexts: readonly { file: string; text: string }[];
  signal?: AbortSignal | undefined;
  changed: () => Promise<{ files: string[]; failure?: string }>;
  cli: () => Promise<string>;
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
 * otherwise), and receives a frozen snapshot of `defaults`. Each plugin runs in
 * its own preemptible worker thread capped by the hook's shared `deadlineAt`
 * and `DEFAULT_PLUGIN_TIMEOUT_MS` (3 s), so even a tight `while (true) {}`
 * loop cannot hang the hook. Failures surface visibly, deduplicated by stable
 * key once per session on tool hooks.
 */
export async function resolveActiveContributors<
  C extends {
    readonly id: string;
    readonly events: readonly HookEvent[];
    readonly enforces?: boolean | undefined;
    readonly priority?: Partial<Record<HookEvent, number>> | undefined;
  },
>(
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
  const builtInIds = defaults.map((c) => c.id);
  const defaultSummaries: DefaultContributorSummary[] = defaults.map((c) => ({
    id: c.id,
    events: [...c.events],
    ...(c.enforces === undefined ? {} : { enforces: c.enforces }),
    ...(c.priority === undefined ? {} : { priority: { ...c.priority } }),
  }));
  const allPlugins = activeWorkerPlugins(root);
  const merged: C[] = [...defaults];
  const warnings: PluginWarning[] = [];
  const loadedMetas: { pluginName: string; scope: string; meta: LoadedHookContributorMeta }[] = [];

  for (const plugin of plugins) {
    const scope = `hooks:${plugin.name}`;
    const timeoutMs = boundedPluginTimeoutMs(deadlineAt, perCapMs);
    const result = await callPluginWorker<{ contributors: LoadedHookContributorMeta[]; warnings: PluginWarning[] }>({
      root,
      scope,
      pluginName: plugin.name,
      timeoutMs,
      payload: {
        op: "loadHooks",
        root,
        plugins: allPlugins,
        plugin,
        builtInIds,
        defaultSummaries,
      },
    });
    if (!result.ok) {
      warnings.push({
        key: `hooks:${result.plugin}:factory:${result.timedOut === true ? "timeout" : "error"}`,
        message: `Hook plugin "${result.plugin}" failed: ${result.reason}`,
      });
      continue;
    }
    warnings.push(...result.value.warnings);
    for (const meta of result.value.contributors) {
      loadedMetas.push({ pluginName: plugin.name, scope, meta });
    }
  }

  const allContributorIds = [...merged.map((c) => c.id), ...loadedMetas.map((m) => m.meta.id)];
  for (const { pluginName, scope, meta } of loadedMetas) {
    const wrapped = {
      id: meta.id,
      events: meta.events,
      ...(meta.enforces === undefined ? {} : { enforces: meta.enforces }),
      ...(meta.priority === undefined ? {} : { priority: meta.priority }),
      async run(ctx: BridgeableContributorContext) {
        const timeoutMs = boundedPluginTimeoutMs(ctx.deadlineAt, ctx.options.contributorTimeoutMs);
        const res = await callPluginWorker<SerializedHookResult | undefined>({
          root: ctx.root,
          scope,
          pluginName,
          timeoutMs,
          signal: ctx.signal,
          payload: {
            op: "runHookContributor",
            handleId: meta.handleId,
            ctx: {
              event: ctx.event,
              root: ctx.root,
              host: ctx.host,
              given: ctx.given,
              session: ctx.session,
              input: ctx.input,
              startedAt: ctx.startedAt,
              writtenFiles: [...ctx.writtenFiles],
              writtenTexts: [...ctx.writtenTexts],
              contributorIds: allContributorIds,
            },
          },
          onMainRpc: (method) => (method === "changed" ? ctx.changed() : ctx.cli()),
        });
        if (!res.ok) throw new Error(res.reason);
        const value = res.value;
        if (value === undefined) return undefined;
        return {
          ...(value.context === undefined ? {} : { context: value.context }),
          ...(value.refuse === undefined ? {} : { refuse: value.refuse }),
          ...(value.advisory === undefined ? {} : { advisory: value.advisory }),
          ...(value.blockStop === undefined ? {} : { blockStop: value.blockStop }),
          ...(value.commitAlways === undefined ? {} : { commitAlways: value.commitAlways }),
          ...(value.commitId === undefined ? {} : { commit: () => runWorkerCommitSync(ctx.root, scope, value.commitId) }),
        };
      },
    } as unknown as C;
    merged.push(wrapped);
  }

  if (warnings.length > 0) {
    const deduped = dedupePluginWarnings(root, event, session, warnings);
    if (deduped.text !== "") {
      merged.push(makeFailureContributor(event, deduped.text, deduped.commit));
    }
  }
  return merged;
}
