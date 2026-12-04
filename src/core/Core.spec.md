# Core

Shared runtime utilities and pure cross-layer data types beneath every other layer: spawn metering, flag parsing, command IO, session tokens, config and package names, agent-host metadata and tool declarations, hook-time record parsing, defect observer registration, pure plugin/Mirrors/boundary/enforcement types, scaffold boundary helpers, path identity, process caches, user directories, self-CLI and package-root paths, lockfiles, atomic file writes, and detached background slots.
layer: core
exposes: index.ts, pure.ts

## invariants
- work scopes open only through the core surface: Internal work scope creation in work-meter.ts is reached only through openWork in index.ts, which src/lifecycle/Lifecycle.spec.md's only runHook opens a work scope (protects: openWork, chokepoint: runHook) governs at the lifecycle boundary.
  protects: openWorkScope
  chokepoint: openWork
  because: exposes: index.ts requires outside callers to import through src/core/index.ts, while chokepoint enforcement rejects barrel re-exports of protected symbols; routing openWorkScope through openWork in index.ts keeps both the single exposed surface and the full chokepoint chain into runHook intact with no internal backdoor
  kinds: none
- core pure surface carries no node imports: src/core/pure.ts and its transitive closure bundle cleanly with esbuild for the browser platform with zero node:* imports, zero Node globals (process, Buffer), and zero mutable observer state; every module in src/core/ imports only node:* or sibling files inside src/core/ and never imports ./index.ts; and src/core/index.ts imports ./work-meter.ts first so child_process metering installs before any other module loads.
  over: every module under src/core/ and the transitive import closure of src/core/pure.ts
  via: src/core/pure.ts carries no node:* imports, every core module stays inside Layer 0, and work-meter loads first
  because: a single barrel that eagerly loads work-meter.ts would break browser bundles the first time client code reads CONFIG_NAME or LOCKFILES, and an internal cycle back into ./index.ts would break work-meter's patch-first evaluation order
  refuted: re-exported userCacheDir from ./user-dir.ts in src/core/pure.ts -> "src/core/pure.ts carries no node:* imports, every core module stays inside Layer 0, and work-meter loads first" went red in core.test.ts on its own assertion (core/user-dir.ts -> node:os, node:path); restored from a copy, green (2026-12-03)
  kinds: none
- atomic text writes pass through writeAtomically: Every production module in src/ that atomically writes text via a temporary sibling file and renameSync routes through writeAtomically in src/core/atomic-write.ts (unique pid+random suffix and cleanup on failure), except src/plugins/syntax-trees.ts (isolated parse-store writer) and src/lexicon/vocabulary-state.ts (multi-file staging directory swap).
  over: every production TypeScript module under src/, and writeAtomically's write, permissions, and cleanup on failure
  via: every atomic writeFileSync + renameSync over a .tmp file in src/ passes through writeAtomically
  because: 14 hand-rolled writeFileSync + renameSync copies had drifted into pid-only or static .tmp names without error cleanup, risking concurrent writer clobbering and leaked temporary files
  refuted: removed rmSync(temporary, { force: true }) from writeAtomically in src/core/atomic-write.ts -> "every atomic writeFileSync + renameSync over a .tmp file in src/ passes through writeAtomically" went red in core.test.ts on its own assertion (leftover .tmp file after failed rename); restored from a copy, green (2026-12-03)
  kinds: none
