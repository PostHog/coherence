- extend a plugin role: A new plugin capability or extension point reads from one registry table, runs through the plugin invoker chokepoint, and is tested across both wrapping and standalone replacement paths.
  when: edit src/plugins/**/*.ts adding provides | edit src/plugins/**/*.ts adding contributes | edit src/**/*.ts adding moduleOf | edit src/**/*.ts adding moduleSyncOf
  step: declare every engine or contribution slot once in the registry table so manifest validation, plugin check duties, notices, and docs read from one source rather than parallel maps
    leaves: one declarative table entry with zero duplicated key lists
  step: route every plugin call in hooks and CI through the bounded plugin invoker rather than calling moduleOf or moduleSyncOf directly
    leaves: zero direct plugin module loads outside the invoker chokepoint
  step: test both extends (wrapping the default) and standalone provides (non-delegating replacement), both warm cache and cold missing cache, and older pluginApi backwards compatibility
    leaves: passing tests covering extends, standalone provides, cold cache, and prior pluginApi
  step: verify every new plugin check duty fails when given a broken plugin (mutation check), so no duty is tautological
    leaves: failing-plugin test case for each new plugin check duty
  pitfall: wildcard exports and scattered plugin loaders let callers bypass the SDK surface and load plugin modules without bounded isolation (ee6ac001, bc2e600b)
  pitfall: hand-listed plugin and hook names drifted from their defining tables until declared-once tests caught them (ae16e263)
  learned: ee6ac001, bc2e600b, ae16e263
  reach: internal
  because: each extension point that duplicates global maps or calls moduleSyncOf directly creates a second execution path where timeouts, parser startup, and cache invalidation diverge from the rest of Coherence
