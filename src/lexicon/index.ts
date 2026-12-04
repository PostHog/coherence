/**
 * Layer 1 (`engines`) light public surface for the Lexicon subsystem.
 *
 * Safe to import statically on CLI and hook startup paths: loads only lexicon
 * loading, compact rendering, recency ordering, strict document parsing, and
 * project lexicon resolution — never corpus scanning, coverage, vocabulary
 * state, maintenance, or optional similarity code (which live behind
 * `src/lexicon/work.ts` for lazy loading).
 */

export {
  loadLexicon,
  acceptedNames,
  rejectedNames,
  deliveredText,
  renderCompact,
  renderCompactWithin,
  tokenEstimate,
  type Lexicon,
  type Delivered,
} from "./lexicon.ts";

export {
  parseLexiconDocument,
  type LexiconDocument,
  type DocumentConcept,
  type DocumentRejectedAlternative,
  type RecordValue,
  type Fields,
  type Metaphors,
  type DocumentRejectedName,
  type DocumentTrustLevel,
  type Ruling,
  type Overload,
} from "./schema.ts";

export { clashText } from "../plugins/lexicon.ts";

export {
  COHERENCE_LEXICON,
  DEFAULT_PROJECT_LEXICON,
  projectLexiconPath,
  vocabularyFacts,
  loadProjectLexicons,
} from "./project.ts";

export { lastNamed } from "./lexicon-recency.ts";

export type { CheckReport } from "./check.ts";
export type { Attention, Coverage, VocabularyTerm } from "./lexicon-coverage.ts";
