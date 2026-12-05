/**
 * The mirror reading's model: pure data types live in Layer 0
 * (`src/core/mirror-types.ts` via `src/core/pure.ts`), re-exported here beside
 * the runtime constant sets (`DOC_FORMS`, `DERIVED`, `EXCLUSION_KEYS`,
 * `DERIVED_EXCLUSION_KEYS`).
 */

import type { ConfigExclusionKey, DerivedExclusionKey, Form } from "../../core/pure.ts";

export type {
  ConfigExclusionKey,
  DerivedExclusionKey,
  EffectMotif,
  EffectSite,
  EffectWrapper,
  Exclusion,
  ExclusionKey,
  Finding,
  Form,
  Group,
  MigrationArrow,
  StackedMigration,
  MirrorHistory,
  MirrorReading,
  MirrorVerdict as Verdict,
  Missed,
  Restatement,
  RestatementConfig,
  RestatementKind,
  RestatementSite,
  SetRef,
} from "../../core/pure.ts";

export const DOC_FORMS: ReadonlySet<Form> = new Set<Form>(["doc-alternation", "doc-table", "prose"]);
/** Sets code derives: never kept by hand, so a finding needs a literal on its other side. */
export const DERIVED: ReadonlySet<Form> = new Set<Form>(["folder", "closure", "exports", "reads"]);
export const EXCLUSION_KEYS: readonly ConfigExclusionKey[] = ["data", "scripts", "values"] as const satisfies readonly ConfigExclusionKey[];
export const DERIVED_EXCLUSION_KEYS: readonly DerivedExclusionKey[] = ["generated", "migrations", "examples", "owned"] as const satisfies readonly DerivedExclusionKey[];
