/**
 * Bundled Mirrors provider (`provides: { mirrors: true }`).
 *
 * Eject this plugin with `coherence plugin eject mirrors` to customize or
 * replace the mirror reading (`read`) and write-time advice (`advise`) for
 * your project while keeping Coherence's caching, hooks, session deduping,
 * orient, query mirrors, CI, and Scope intact.
 *
 * To wrap instead of replacing, write a plugin with `"extends": "mirrors"`
 * and delegate to `context.base`.
 *
 * Imports types only so hooks load zero extra modules when this provider is
 * active.
 */

import type { MirrorsContext, MirrorsProvider, PluginModule } from "../../src/plugins/sdk/api.ts";

export function createMirrorsProvider(context: MirrorsContext): MirrorsProvider {
  return {
    async read(root, options) {
      if (context.base === undefined) throw new Error("mirrors provider requires a base provider or a custom read() implementation");
      return context.base.read(root, options);
    },
    advise(input) {
      return context.base?.advise?.(input) ?? [];
    },
  };
}

export default {
  mirrors: createMirrorsProvider,
} satisfies PluginModule;
