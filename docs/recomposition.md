# Recomposing Coherence

Coherence's architecture separates four layers (`core`, `substrate`, `engines`, and `composers`) with zero component cycles and zero layer violations. External tools, CI workflows, editors, and custom agent hosts can consume individual engines directly through three seams.

## 1. Published package subpath exports

Every decomposed surface ships compiled ES modules (`.js`) alongside TypeScript declarations (`.d.ts`) under `@posthog/coherence`:

| Subpath | Runtime | Purpose |
| --- | --- | --- |
| `@posthog/coherence/plugin` | Node | Language and mirror plugin interface (`PLUGIN_API`, adapter helpers, mirror extractors) |
| `@posthog/coherence/records` | Node | Journal, work order, run, config, peer, and trace loaders (plus derived-file write helpers) |
| `@posthog/coherence/records/pure` | Browser / Node | Zero-`node:*` record shapes, defect folding, and run views |
| `@posthog/coherence/lexicon` | Node | Lexicon loading, compact rendering, recency ordering, and schema parsing |
| `@posthog/coherence/structure` | Node | Component interface analysis, entrance ranking, and undeclared entrance scans |
| `@posthog/coherence/structure/pure` | Browser / Node | Zero-`node:*` entrance coverage derivations and language-read helpers |
| `@posthog/coherence/mirrors` | Node | Full mirror reading (`readMirrors`), threshold policy, and write-time advice (`adviseFile`, `sessionAdvice`) |
| `@posthog/coherence/boundaries` | Node | Component cycle, layer, exposed surface, gravity well, and split-cluster analysis |
| `@posthog/coherence/hooks` | Node | Unified production hook pipeline (`runHook`, `DEFAULT_CONTRIBUTORS`, `createHookRunner`, and standalone contributors) |

Pure subpaths (`*/pure`) import no `node:*` built-ins and are safe to bundle for browser views. Internal utilities (`src/core/`) are intentionally held back from `package.json` `exports` until their consumer surface stabilizes.

## 2. Composable hook pipeline (`@posthog/coherence/hooks`)

Production `runHook` executes `DEFAULT_CONTRIBUTORS` through one shared contributor pipeline. An adopter or custom agent host can compose a focused subset of checks or append project-specific contributors alongside `DEFAULT_CONTRIBUTORS` without forking `hook.ts`:

```ts
import {
  boundariesContributor,
  createHookRunner,
  mirrorsAdviceContributor,
  type HookContributor,
} from "@posthog/coherence/hooks";

const customCheck: HookContributor = {
  id: "custom-note",
  events: ["PreToolUse"],
  run(ctx) {
    if (ctx.writtenFiles.some((f) => f.startsWith("migrations/"))) {
      return { context: "Remember to keep schema changes backward-compatible." };
    }
  },
};

const run = createHookRunner([boundariesContributor, mirrorsAdviceContributor, customCheck]);
const result = await run("PreToolUse", input, projectRoot);
if (result.stdout) process.stdout.write(result.stdout);
result.commit?.();
```

`createHookRunner` delegates through `runHook`, so project root confinement (exit 78), work metering, hook voice files, commit-after-write callbacks, `Stop` deduplication/carry-over, nested-project lazy orient (when `orient` is in the contributor list), whole-hook deadlines with `ctx.signal` cancellation (`deadlineMs`, default 50 s), and `SubagentStop` refusals (exit 2 when `stop_hook_active` is not set) stay enforced in one chokepoint. Enforcing contributors (`enforces: true`) fail closed on throw or timeout at `SubagentStop`; advisory contributors stay advisory.

Built-in contributors:
- `boundariesContributor`: layer, cycle, and exposed-surface checks across `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, and `SubagentStop`.
- `mirrorsAdviceContributor`: hook-fast write-time advice against `.coherence/mirrors/advice.json` on `PreToolUse`, overlay folding on `PostToolUse`, and stop summaries.
- `lexiconCheckContributor`: rejected-name and unknown-noun checks over changed files on `Stop` and `SubagentStop`.
- `specAtEditContributor`: per-file spec and practice syntax checks on `PostToolUse`.

## 3. Standalone `--json` CLI verbs

Polyglot tools and CI jobs can invoke Coherence's engines as standalone JSON commands without parsing prose:

```sh
# Hook-fast write-time advice (< 10 ms in-process, never starts tree-sitter parsers)
coherence mirrors advice --file src/app.ts --text "export const X = 1;" --json
coherence mirrors advice --file src/app.ts --stdin --json
coherence mirrors advice --file src/app.ts --json

# Full mirror reading (top-level alias of `coherence query mirrors`)
coherence mirrors --json

# Latest verdict per enforcement across every run
coherence run --status --json

# Journal records, citations, and open escalations
coherence journal --json

# Spec gaps from the last complete Structure reading
coherence query gaps --json

# Undeclared entrances scanned from the current tree
coherence query undeclared --json

# Component cycles, layer crossings, exposed surfaces, gravity wells, and split clusters
coherence boundaries --json
```
