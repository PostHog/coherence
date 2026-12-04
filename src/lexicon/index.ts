/**
 * Layer 1 (`engines`) public surface for the Lexicon subsystem.
 *
 * Every external component (`src/spec/`, `src/lifecycle/`, `src/readings/`,
 * `src/cli.ts`) imports lexicon functionality through this entry point.
 *
 * Intentionally NOT exported here:
 * - `collectFiles` and `readCorpus` stay internal to `src/lexicon/` so the
 *   corpus-reading chokepoint (`protects: collectFiles`, `chokepoint: readCorpus`)
 *   has no barrel re-export.
 * - `lexicon-similarity.ts` stays lazy-loaded inside `lexicon-cli.ts` so
 *   optional offline embedding code is never loaded on startup or hook paths.
 */

export {
  loadLexicon,
  parseLexicon,
  acceptedNames,
  rejectedNames,
  aliasNames,
  namesOfAlternative,
  firstSentence,
  byRecency,
  deliveredText,
  renderPointer,
  renderCompact,
  renderCompactWithin,
  tokenEstimate,
  type Lexicon,
  type Concept,
  type RejectedAlternative,
  type RejectedName,
  type LayerInfo,
  type AlternativeName,
  type LastNamed,
  type Shown,
  type Delivered,
} from "./lexicon.ts";

export {
  parseLexiconDocument,
  LexiconShapeError,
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

export {
  pluginLayers,
  declaredNames,
  clashText,
  composeStack,
  type PluginLayer,
  type LayerClash,
} from "../plugins/lexicon.ts";

export {
  COHERENCE_LEXICON,
  CONFIG_FILE,
  DEFAULT_PROJECT_LEXICON,
  PACKAGE_NAME,
  real,
  within,
  projectLexiconPath,
  retiredLexiconNames,
  vocabularyFacts,
  isCoherenceItself,
  loadProjectLexicons,
  type ProjectLexicons,
  type VocabularyFacts,
} from "./project.ts";

export { lastNamed } from "./lexicon-recency.ts";

export {
  runCheck,
  formatReport,
  hasFindings,
  failingRejected,
  recordVetter,
  recordStrings,
  corpusFiles,
  identifierWords,
  normalizeTerm,
  type CheckOptions,
  type CheckReport,
  type RejectedFinding,
  type UnknownFinding,
} from "./check.ts";

export {
  lexiconCoverage,
  lexiconReading,
  attention,
  attentionText,
  awaitsReview,
  coverageText,
  recordProse,
  KEPT_USES_PER_TERM,
  DISPOSITIONS,
  APPLY_CHOSE,
  applyChose,
  digest,
  isSettled,
  boundedTerm,
  type Coverage,
  type Attention,
  type VocabularyTerm,
  type VocabularyUse,
  type Candidate,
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
  proposalIdOf,
  lexiconTarget,
  confined,
  type ChangeAction,
  type Change,
  type Proposal,
  type Who,
} from "./lexicon-maintain.ts";

export {
  BASELINE_CHOSE,
  findingDigest,
  readBaseline,
  recordBaseline,
  applyBaseline,
  type BaselineSummary,
} from "./lexicon-baseline.ts";

export { singular, singularForms } from "./inflection.ts";
export { STOPLIST, FUNCTION_WORDS, FUNCTION_WORD_SET } from "./stoplist.ts";
export { WELL_KNOWN_FILE, wellKnown, isWellKnown, type WellKnown } from "./well-known.ts";
