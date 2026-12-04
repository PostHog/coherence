/**
 * Layer 1 (`engines`) heavy public surface for the Lexicon subsystem:
 * corpus checking, vocabulary coverage, kept incremental index, CLI commands,
 * and proposal/apply maintenance.
 *
 * Hook and CLI startup paths must load this module lazily (via dynamic
 * `import(...)`) so read-only tool hooks and lightweight commands never pay
 * for corpus/coverage/maintenance module loading.
 *
 * Intentionally NOT exported here:
 * - `collectFiles` and `readCorpus` stay internal to `src/lexicon/` so the
 *   corpus-reading chokepoint has no barrel re-export.
 * - `lexicon-similarity.ts` stays dynamically imported inside `lexicon-cli.ts`.
 */

export {
  EXCLUDED_NAMES,
  runCheck,
  formatReport,
  hasFindings,
  failingRejected,
  recordVetter,
  recordStrings,
  corpusFiles,
} from "./check.ts";

export {
  lexiconCoverage,
  attention,
  attentionText,
  awaitsReview,
  recordProse,
  KEPT_USES_PER_TERM,
  DISPOSITIONS,
} from "./lexicon-coverage.ts";

export {
  currentReading,
  editVocabulary,
  keptReading,
  headCommit,
  treeKeys,
} from "./vocabulary-state.ts";

export {
  LEXICON_WORK_USAGE,
  lexiconWorkCommand,
  coverageChanges,
  heldCandidates,
  holdCandidates,
  introducedCandidates,
  pendingCandidates,
  baselinePath,
  priorBaseline,
  saveBaseline,
  deliverCandidates,
} from "./lexicon-cli.ts";

export {
  CHANGE_ACTIONS,
  propose,
  applyProposal,
} from "./lexicon-maintain.ts";

export { singular, singularForms } from "./inflection.ts";
