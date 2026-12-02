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
 */

import { defaultMirrorsProvider, type MirrorsContext, type MirrorsProvider, type PluginModule } from "../../src/plugins/api.ts";

export function createMirrorsProvider(context: MirrorsContext): MirrorsProvider {
  const base = context.base ?? defaultMirrorsProvider();
  return {
    async read(root, options) {
      return base.read(root, options);
    },
    advise(input) {
      return base.advise?.(input) ?? [];
    },
  };
}

export default {
  mirrors: createMirrorsProvider,
} satisfies PluginModule;
