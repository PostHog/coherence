# Lexicon

The vocabulary engine: parsing and strict document validation, plugin lexicon stack composition, rejected-name checking, corpus vocabulary coverage and kept incremental index, nomination, inflection, well-known names, recency ranking, and proposal/apply maintenance.
layer: engines
exposes: index.ts

## invariants
- lexicon engine stays inside layer engines: Every production module under src/lexicon/ imports only node:*, sibling files inside src/lexicon/ (never ./index.ts), src/core/index.ts, substrate modules (src/adapters/, src/plugins/), or peer engine modules (src/journal/, src/enforcement/), and never imports upward into src/lifecycle/, src/readings/, or src/cli.ts; src/lexicon/index.ts never exports collectFiles or eagerly imports lexicon-similarity.ts; and COHERENCE_LEXICON and WELL_KNOWN_FILE resolve to existing files on disk.
  over: every production TypeScript module under src/lexicon/, src/lexicon/index.ts, COHERENCE_LEXICON, and WELL_KNOWN_FILE
  via: src/lexicon/ stays inside layer engines, keeps collectFiles and lexicon-similarity out of index.ts, and resolves its shipped data files
  because: the lexicon engine was extracted out of src/lifecycle/ to remove upward imports from src/spec/ and src/plugins/ and shrink the lifecycle god-folder; keeping it strictly acyclic below composers prevents layer drift, keeps the collectFiles/readCorpus chokepoint free of barrel re-exports, avoids loading optional embedding code at startup, and ensures shipped data files resolve at this folder depth
  refuted: re-exported collectFiles from ./check.ts in src/lexicon/index.ts -> "src/lexicon/ stays inside layer engines, keeps collectFiles and lexicon-similarity out of index.ts, and resolves its shipped data files" went red in lexicon-boundary.test.ts on its own assertion (src/lexicon/index.ts must not re-export the protected collectFiles symbol); restored, green (2026-12-03)
  kinds: none
