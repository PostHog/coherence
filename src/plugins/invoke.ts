/**
 * Runtime plugin invocation helpers.
 *
 * - `invokePlugin` loads and runs async plugin calls in-process with a promise
 *   timeout (used by `plugin check` and off-loop readings).
 * - `invokePluginSync` / `runPluginCallSync` wrap synchronous direct API calls
 *   (CLI / library entry points) so load/runtime errors return a discriminated
 *   `{ ok: false, plugin, reason }` result without discarding valid completed
 *   results.
 * - For harness hooks and CI (`runHook`, `ci report`), where even a synchronous
 *   infinite loop (`while (true) {}`) must never stall the caller,
 *   `src/lifecycle/plugin-runner.ts` executes project plugins inside a
 *   preemptible `node:worker_threads` sandbox and terminates timed-out workers.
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
 * Execute a synchronous in-process plugin callback and return a discriminated
 * result. Synchronous code cannot be preempted in-process, so completed calls
 * always preserve their computed value rather than discarding it after the fact;
 * hook and CI callers use `src/lifecycle/plugin-runner.ts` for hard worker
 * termination.
 */
export function runPluginCallSync<T>(
  pluginName: string,
  fn: () => T,
  options: PluginInvokeOptions = {},
): PluginInvokeResult<T> {
  const started = Date.now();
  try {
    const value = fn();
    return { ok: true, value, elapsedMs: Date.now() - started };
  } catch (error) {
    if (options.rethrow?.(error) === true) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, plugin: pluginName, reason, elapsedMs: Date.now() - started };
  }
}

/**
 * Load `plugin`'s module synchronously and execute `fn(mod)` through
 * `runPluginCallSync`.
 */
export function invokePluginSync<T>(
  plugin: LoadedPlugin,
  fn: (mod: PluginModule) => T,
  options: PluginInvokeOptions = {},
): PluginInvokeResult<T> {
  return runPluginCallSync(plugin.name, () => fn(moduleSyncOf(plugin)), options);
}
