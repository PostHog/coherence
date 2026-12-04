# Plugin SDK

The plugin authoring SDK barrel (`@posthog/coherence/plugin`, `src/plugins/sdk/api.ts`) and eject command (`coherence plugin eject`): a composer that re-exports core, adapter, engine, and Mirrors helpers for bundled and ejected plugins without pulling engine reliance down into substrate (`src/plugins/`).
layer: composers
exposes: api.ts, eject.ts

## invariants
- plugin SDK stays in composers and ships the package surface: src/plugins/sdk/ stays in layer composers with exposes: api.ts, eject.ts, zero core, substrate, or engine modules statically import it, package.json's ./plugin export and tsconfig.plugin-types.json point to dist/plugins/sdk/api.{js,d.ts}, src/build.ts emits backwards-compatible dist/plugins/api.{js,d.ts} shims, src/plugins/registry.ts redirects both new and legacy dist specifiers to ./sdk/api, and eject.ts rewrites CORE_SPECIFIER to @posthog/coherence/plugin.
  over: every production module under src/, package.json, tsconfig.plugin-types.json, src/build.ts, src/plugins/registry.ts, and src/plugins/sdk/eject.ts
  via: src/plugins/sdk/ stays in composers, has zero lower-layer static importers, and stays wired to package.json, tsconfig, build shim, and registry
  because: keeping the plugin SDK barrel out of substrate breaks the substrate->engines upward imports and prevents hooks from pulling Mirrors/engine closures, while holding package exports, dist shims, registry redirection, and eject rewriting in one invariant stops silent drift across the SDK surface
  refuted: removed dist/plugins/api.js backwards-compatibility shim emission from src/build.ts -> "src/plugins/sdk/ stays in composers, has zero lower-layer static importers, and stays wired to package.json, tsconfig, build shim, and registry" went red in sdk-boundary.test.ts on its own assertion; restored byte for byte, green batched and alone (2026-12-04)
  kinds: none
