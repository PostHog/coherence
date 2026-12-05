/**
 * Bundled Boundaries provider (`provides: { boundaries: true }`).
 *
 * Eject this plugin with `coherence plugin eject boundaries` to customize or
 * replace component boundary analysis (`analyze`), write-time import steering
 * (`checkWrites`), pre-edit hub context nudges (`checkHubContext`), and PR
 * boundary deltas (`computeDelta`) while keeping Coherence's caching, baseline,
 * hooks, CLI, and CI integration intact.
 *
 * To wrap instead of replacing, write a plugin with `"extends": "boundaries"`
 * and delegate to `context.base`.
 *
 * Imports types only so hooks load zero extra modules when this provider is
 * active.
 */

import type { BoundariesContext, BoundariesProvider, PluginModule } from "../../src/plugins/sdk/api.ts";

export function createBoundariesProvider(context: BoundariesContext): BoundariesProvider {
  return {
    analyze(root, options) {
      if (context.base === undefined) throw new Error("boundaries provider requires a base provider or a custom analyze() implementation");
      return context.base.analyze(root, options);
    },
    checkWrites(root, writes, cache) {
      return context.base?.checkWrites?.(root, writes, cache) ?? [];
    },
    checkHubContext(input) {
      return context.base?.checkHubContext?.(input) ?? [];
    },
    computeDelta(root, base, changedFiles, options) {
      return context.base?.computeDelta?.(root, base, changedFiles, options);
    },
  };
}

export default {
  boundaries: createBoundariesProvider,
} satisfies PluginModule;
