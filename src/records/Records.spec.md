# Records

Sharded append-only record store primitives, read-only journal, work, and run loaders, enforcement config, peer repository readings, and transient hook and trace readers: the reusable substrate beneath every engine.
layer: substrate
exposes: index.ts, pure.ts

## invariants
- pure records surface stays browser-safe: `src/records/pure.ts` and its transitive closure bundle cleanly for the browser platform with esbuild using zero `node:*` imports, neither `src/records/index.ts` nor `src/records/pure.ts` exports any write chokepoint (`appendRecord`, `appendRecordTo`, `appendWork`, `appendRun`, `appendRefutation`, `journalDir`, `recordId`), and every module under `src/records/` imports only `node:*`, sibling files inside `src/records/`, `src/core/`, `src/adapters/`, or `src/plugins/` — never `engines` or `composers`.
  over: `src/records/pure.ts` bundled with esbuild for the browser, every export of `src/records/index.ts` and `src/records/pure.ts`, and every reference out of `src/records/`
  via: src/records/pure.ts bundles for the browser with zero node built-ins, exports no write chokepoint, and src/records/ imports nothing above substrate
  because: Scope's browser page and every engine read record shapes, folding helpers, and store loaders through `src/records/`; a `node:*` import in `pure.ts` breaks the Scope bundle, exporting a protected writer here would bypass its chokepoint in `src/journal/` or `src/enforcement/`, and an upward reference into an engine would reintroduce the five-component cycle this extraction broke
  crossing: record -> reading
  refuted: re-exported readAllSaid from ./hook-said.ts in src/records/pure.ts -> "src/records/pure.ts bundles for the browser with zero node built-ins, exports no write chokepoint, and src/records/ imports nothing above substrate" went red in src/records/records.test.ts on its own assertion; restored byte for byte (cmp), green batched and alone (2026-12-04)
  kinds: none
