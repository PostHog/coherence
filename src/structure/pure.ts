/**
 * Browser-safe pure surface of the Layer 2 Structure engine (`src/structure/`):
 * shared reading types, entrance coverage derivations, and language-read helpers.
 *
 * Carries zero `node:*` imports across its entire transitive closure so the
 * browser-bundled Scope UI (`src/readings/scope/page.ts` / `model.ts`) imports
 * it directly without pulling in language servers, `node:fs`, or worker code.
 */

export type {
  EntranceComponentSpec,
  EntranceGuard,
  EntranceResolution,
  InterfacePartial,
  InterfaceReading,
  InterfaceSymbol,
  InterfaceUnanswered,
  KeptReport,
  ReachReference,
  ScopedReading,
} from "./types.ts";

export {
  CANDIDATE_RULES,
  RULE_PLURALS,
  candidateRulesOf,
  coverageLine,
  coverageOf,
  groupLine,
  notDetectedOf,
  type CoverageGroup,
  type EntranceCoverage,
} from "./entrance-coverage.ts";

export {
  setLanguageData,
  type CandidateRule,
  type LanguageData,
} from "../plugins/language-data.ts";

export {
  DECLARED_NOT_READ,
  languagesRead,
  languagesReadLine,
  primaryOnly,
  scannedLanguagesRead,
  type DeclaredLanguages,
  type LanguageNotRead,
  type LanguagesRead,
} from "../plugins/languages-read.ts";
