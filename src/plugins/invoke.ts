/**
 * Bounded, fail-loud runtime plugin invocation chokepoint.
 *
 * Every runtime plugin hook (`contributes.hooks`) and CI delta contributor
 * (`contributes.ciDelta`) loads and executes through `invokePlugin` so:
 *   1. Module loading (`moduleOf`) and factory/callback execution share one
 *      explicit timeout budget (a hanging plugin cannot stall hooks or CI).
 *   2. Failures return a discriminated `{ ok: false, plugin, reason }` result
 *      instead of disappearing in an empty `catch {}` block.
 */

import type { LoadedPlugin, PluginModule } from "./plugin.ts";
import { moduleOf } from "./registry.ts";

/** Default per-plugin timeout when callers do not pass a tighter deadline. */
export const DEFAULT_PLUGIN_TIMEOUT_MS = 3_000;

export type PluginInvokeResult<T> =
  | { ok: true; value: T }
  | { ok: false; plugin: string; reason: string };

/**
 * Load `plugin`'s module and execute `fn(mod)` within `timeoutMs`.
 * Never throws: timeouts, load errors, and callback exceptions all return
 * `{ ok: false, plugin: plugin.name, reason }` so callers must handle or report them.
 */
export async function invokePlugin<T>(
  plugin: LoadedPlugin,
  fn: (mod: PluginModule) => Promise<T> | T,
  options: { timeoutMs?: number } = {},
): Promise<PluginInvokeResult<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS;
  if (timeoutMs <= 0) {
    return { ok: false, plugin: plugin.name, reason: `plugin deadline exceeded (${timeoutMs}ms remaining)` };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const task = (async (): Promise<T> => {
      const mod = await moduleOf(plugin);
      return await fn(mod);
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    });
    const value = await Promise.race([task, timeout]);
    return { ok: true, value };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, plugin: plugin.name, reason };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
