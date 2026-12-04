/**
 * Language-agnostic Mirrors plugin interfaces (pluginApi 5):
 * canonical definitions live in Layer 0 (`src/core/mirror-types.ts` via
 * `src/core/pure.ts`) so substrate (`src/plugins/plugin.ts`) and Layer 2
 * (`src/readings/mirrors/`) share one interface without upward layer imports.
 */

export type {
  AdviceListMatch,
  AdviceOverlayHomes,
  FileMirrorFacts,
  MirrorAdviceInput,
  MirrorAdviceSyntax,
  MirrorExtractor,
  MirrorFileInput,
  MirrorModuleImport,
  MirrorOptions,
  MirrorSetCandidate,
  MirrorsContext,
  MirrorsProvider,
} from "../../core/pure.ts";
