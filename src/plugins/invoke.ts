/**
 * Bounded, fail-loud runtime plugin invocation chokepoint.
 *
 * Every runtime plugin call (`contributes.hooks`, `contributes.ciDelta`, and
 * custom engine providers like `boundaries`) loads and executes through this
 * module so:
 *   1. Module loading (`moduleOf` / `moduleSyncOf`) and factory/callback
 *      execution share one explicit timeout budget (a hanging or slow plugin
 *      cannot stall hooks or CI).
 *   2. Failures return a discriminated `{ ok: false, plugin, reason, timedOut? }`
 *      result instead of disappearing in an empty `catch {}` block.
 */

import type { LoadedPlugin, PluginModule } from "./plugin.ts";
import { moduleOf, moduleSyncOf } from "./registry.ts";

/** Default per-plugin timeout when callers do not pass a tighter deadline. */
export const DEFAULT_PLUGIN_TIMEOUT_MS = 3_000;

export type PluginInvokeResult<T> =
  | { ok: true; value: T; elapsedMs: number }
  | { ok: false; plugin: string; reason: string; timedOut?: boolean; elapsedMs: number };

export interface PluginInvokeOptions {
  timeoutMs?: number;
  /** Optional predicate for internal sentinel errors (e.g. COHERENCE_PARSERS_NOT_STARTED) that must propagate rather than be treated as plugin failures. */
  rethrow?: (error: unknown) => boolean;
}

/**
 * Load `plugin`'s module and execute `fn(mod)` asynchronously within `timeoutMs`.
 * Never throws (unless `rethrow` matches): timeouts, load errors, and callback
 * exceptions all return `{ ok: false, plugin: plugin.name, reason }` so callers
 * must handle or report them.
 */
export async function invokePlugin<T>(
  plugin: LoadedPlugin,
  fn: (mod: PluginModule) => Promise<T> | T,
  options: PluginInvokeOptions = {},
): Promise<PluginInvokeResult<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS;
  const started = Date.now();
  if (timeoutMs <= 0) {
    return {
      ok: false,
      plugin: plugin.name,
      reason: `plugin deadline exceeded (${timeoutMs}ms remaining)`,
      timedOut: true,
      elapsedMs: 0,
    };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let didTimeout = false;
  try {
    const task = (async (): Promise<T> => {
      const mod = await moduleOf(plugin);
      return await fn(mod);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        didTimeout = true;
        reject(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const value = await Promise.race([task, timeout]);
    const elapsedMs = Date.now() - started;
    if (elapsedMs > timeoutMs) {
      return {
        ok: false,
        plugin: plugin.name,
        reason: `timed out after ${timeoutMs}ms (took ${elapsedMs}ms)`,
        timedOut: true,
        elapsedMs,
      };
    }
    return { ok: true, value, elapsedMs };
  } catch (error) {
    if (options.rethrow?.(error) === true) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      plugin: plugin.name,
      reason,
      ...(didTimeout ? { timedOut: true } : {}),
      elapsedMs: Date.now() - started,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Execute a synchronous plugin callback under the same bounded, fail-loud
 * result shape as `invokePlugin`.
 */
export function runPluginCallSync<T>(
  pluginName: string,
  fn: () => T,
  options: PluginInvokeOptions = {},
): PluginInvokeResult<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS;
  if (timeoutMs <= 0) {
    return {
      ok: false,
      plugin: pluginName,
      reason: `plugin deadline exceeded (${timeoutMs}ms remaining)`,
      timedOut: true,
      elapsedMs: 0,
    };
  }
  const started = Date.now();
  try {
    const value = fn();
    const elapsedMs = Date.now() - started;
    if (elapsedMs > timeoutMs) {
      return {
        ok: false,
        plugin: pluginName,
        reason: `timed out after ${timeoutMs}ms (took ${elapsedMs}ms)`,
        timedOut: true,
        elapsedMs,
      };
    }
    return { ok: true, value, elapsedMs };
  } catch (error) {
    if (options.rethrow?.(error) === true) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, plugin: pluginName, reason, elapsedMs: Date.now() - started };
  }
}

/**
 * Load `plugin`'s module synchronously and execute `fn(mod)` through the
 * unified bounded, fail-loud result chokepoint.
 */
export function invokePluginSync<T>(
  plugin: LoadedPlugin,
  fn: (mod: PluginModule) => T,
  options: PluginInvokeOptions = {},
): PluginInvokeResult<T> {
  return runPluginCallSync(plugin.name, () => fn(moduleSyncOf(plugin)), options);
}
