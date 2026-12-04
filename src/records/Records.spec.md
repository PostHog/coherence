# Records

Sharded append-only record store primitives, read-only journal, work, and run loaders, enforcement config, peer repository readings, and transient hook and trace readers: the reusable substrate beneath every engine.
layer: substrate
exposes: index.ts, pure.ts, write.ts

## invariants
- pure records surface stays browser-safe: `src/records/pure.ts` and its transitive closure bundle cleanly for the browser platform with esbuild using zero `node:*` imports; neither `src/records/index.ts` nor `src/records/pure.ts` exports any write chokepoint (`appendRecord`, `appendRecordTo`, `appendWork`, `appendRun`, `appendRefutation`, `journalDir`, `recordId`) or store-writing primitive (`appendWhole`, `shardFor`, `noteRunAppend`, `noteSitesAppend`, `compactRecord`, `sitesUpdates`, `keepSaid`); `src/records/write.ts` is imported in production `src/` code only by the audited writers (`src/journal/store.ts`, `src/journal/work.ts`, `src/enforcement/record.ts`, `src/lifecycle/hook.ts`); every module under `src/records/` imports only `node:*`, sibling files inside `src/records/`, `src/core/`, `src/adapters/`, or substrate `src/plugins/` (never `src/plugins/check/`, `src/plugins/sdk/`, `engines`, or `composers`); every cache-version path in `run-index.ts` exists; and no non-fixture TypeScript source under `src/` contains raw C0 control bytes outside tab, LF, and CR.
  over: `src/records/pure.ts` bundled with esbuild for the browser, every export of `src/records/index.ts` and `src/records/pure.ts`, every production importer of `src/records/write.ts`, every reference out of `src/records/`, `run-index.ts` cache-version tables, and every non-fixture `.ts` file under `src/`
  via: src/records/pure.ts bundles for the browser with zero node built-ins, exports no write chokepoint, and src/records/ imports nothing above substrate
  because: Scope's browser page and every engine read record shapes, folding helpers, and store loaders through `src/records/`; a `node:*` import in `pure.ts` breaks the Scope bundle, exposing raw store-writing primitives on `index.ts` would let callers bypass chokepoints in `src/journal/` or `src/enforcement/`, an upward reference into an engine or composer (including `plugins/check` or `plugins/sdk`) would reintroduce cycles, and raw NUL bytes in source files silently corrupt copies and diffs
  crossing: record -> reading
  refuted: re-exported readAllSaid from ./hook-said.ts in src/records/pure.ts -> "src/records/pure.ts bundles for the browser with zero node built-ins, exports no write chokepoint, and src/records/ imports nothing above substrate" went red in src/records/records.test.ts on its own assertion; restored byte for byte (cmp), green batched and alone (2026-12-04)
  kinds: none
