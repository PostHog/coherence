- scan and project project files: Any delta scan or edit-time projection reuses the canonical project exclusion predicate and delegates language syntax to language plugins.
  when: edit src/economy/**/*.ts adding extractImports | edit src/readings/mirrors/**/*.ts adding extractImports | edit src/lifecycle/**/*.ts adding apply_patch
  step: filter every scanned or overridden path through the canonical exclusion predicate and source-file check rather than matching extensions by hand
    leaves: test proving ignored and test paths are excluded from both base and delta scans
  step: project the full post-edit file text when evaluating whole-file predicates on tool inputs, and bail cleanly when a partial snippet cannot be projected
    leaves: test covering partial edit inputs alongside full writes
  step: keep language-specific syntax patterns inside language plugins rather than adding extension checks or language regexes under src/
    leaves: language-agnostic core scan with syntax delegated through the plugin interface
  pitfall: type-position dynamic imports and extension-based scans pulled skipped files into runtime references (4b487e0d, bc2e600b)
  pitfall: nested project lookups and diff-scoped checks drifted when a second path resolver bypassed the canonical one (e3a450c3)
  learned: 4b487e0d, e3a450c3, bc2e600b
  reach: internal
  because: a delta or edit-time scanner that re-implements file filtering or language syntax produces false alarms on ignored files and diverges from the whole-tree reading
