# Core

Shared zero-domain runtime utilities beneath every other layer: spawn metering, flag parsing, command IO, session tokens, config names, process caches, user directories, self-CLI paths, lockfiles, and atomic file writes.
layer: core
exposes: index.ts

## invariants
- work scopes open only through the core surface: Internal work scope creation in work-meter.ts is reached only through openWork in index.ts, which runHook governs at the lifecycle boundary.
  protects: openWorkScope
  chokepoint: openWork
  because: exposes: index.ts requires outside callers to import through src/core/index.ts, while chokepoint enforcement rejects barrel re-exports of protected symbols; routing openWorkScope through openWork in index.ts keeps both the single exposed surface and the full chokepoint chain intact with no internal backdoor
  kinds: none
