# Plugin SDK

The plugin authoring SDK barrel (`@posthog/coherence/plugin`, `src/plugins/sdk/api.ts`) and eject command (`coherence plugin eject`): a composer that re-exports core, adapter, engine, and Mirrors helpers for bundled and ejected plugins without pulling engine reliance down into substrate (`src/plugins/`).
layer: composers
exposes: api.ts, eject.ts
