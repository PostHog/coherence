/**
 * Strict schema parser for lexicon JSON documents, shared by lexicon
 * maintenance (so no malformed edit reaches disk) and the Scope reading.
 * Pure TypeScript with zero runtime imports so type-only callers (including
 * browser bundles) never pull in Node built-ins.
 */

/** One alternative that was considered for a concept and refused, with why. */
export interface DocumentRejectedAlternative {
  alternative: string;
  because: string;
}

/** A value inside a record: prose, a list, or a nested record. */
export type RecordValue =
  | string
  | number
  | boolean
  | null
  | RecordValue[]
  | { [key: string]: RecordValue };

/** A record of named values, in file order. */
export type Fields = Record<string, RecordValue>;

/**
 * One concept as parsed strictly from a lexicon JSON document: vocabulary keys,
 * `detail` and `provenance` kept whole, and every other key preserved in `record`.
 */
export interface DocumentConcept {
  name: string;
  definition: string;
  /** Absent when the lexicon records no status for the concept. */
  status?: string;
  /** Names the concept also goes by. */
  aliases: string[];
  instances?: string[];
  rejected: DocumentRejectedAlternative[];
  not_to_be_confused_with: string[];
  /** Named properties the definition relies on, each a short statement. */
  properties: Fields;
  related: string[];
  open_questions: string[];
  /** Definitional sub-structure: nested prose, lists and objects. Empty when the file has none. */
  detail: Fields;
  /** History: owner_words, metaphor, evidence, defined_by and similar. Empty when the file has none. */
  provenance: Fields;
  /** Every other field of the entry, in file order. */
  record: Fields;
}

/** Named metaphors that several concepts lean on, keyed by their short name. */
export type Metaphors = Record<string, string>;

/** One name a project lexicon refuses at the top level, with why. Distinct from a concept's rejected alternatives. */
export interface DocumentRejectedName {
  concept: string;
  because: string;
  decided_by?: string;
}

/** One entry in the short list a project declares for crossings: an instance of Coherence's trust level. */
export interface DocumentTrustLevel {
  name: string;
  meaning: string;
  /** Whether it comes from outside the system's control, as the entry spec marks it; absent reads as inside. */
  outside?: boolean;
}

/** A ruling on a term: how a contested or uncertain name is to be used. */
export interface Ruling {
  term: string;
  ruling: string;
  decided_by?: string;
}

/** A term found carrying more than one sense, with the senses and where each lives. */
export interface Overload {
  term: string;
  senses: string[];
  where?: string;
  ruling?: string;
}

/** One lexicon file, strictly parsed. Coherence's own and a project's share this shape. */
export interface LexiconDocument {
  version: number;
  project?: string;
  status?: string;
  purpose?: string;
  source?: string;
  completed?: string;
  concepts: DocumentConcept[];
  metaphors: Metaphors;
  /** The file's own account of how a concept is split. Kept, never rendered. */
  shape?: Fields;
  /** Undefined when the file does not speak of them; empty when it says there are none. */
  rejected_names?: DocumentRejectedName[];
  /** Concepts the lexicon retired, each as it stood, with why it left. */
  retired?: DocumentConcept[];
  trust_levels?: DocumentTrustLevel[];
  rulings?: Ruling[];
  candidate_overloads?: Overload[];
  uncertain?: Ruling[];
  /** Every other top-level field of the file, in file order. */
  record: Fields;
}

/** The keys of a concept entry that are vocabulary, detail, or provenance. Everything else is record. */
const CONCEPT_KEYS = new Set([
  "name",
  "definition",
  "status",
  "aliases",
  "instances",
  "rejected",
  "not_to_be_confused_with",
  "properties",
  "related",
  "open_questions",
  "detail",
  "provenance",
]);

/** The top-level keys of a lexicon file that the model has a place for. */
const LEXICON_KEYS = new Set([
  "version",
  "project",
  "status",
  "purpose",
  "source",
  "completed",
  "concepts",
  "metaphors",
  "shape",
  "rejected",
  "retired",
  "trust_levels",
  "rulings",
  "candidate_overloads",
  "uncertain",
]);

export class LexiconShapeError extends Error {
  constructor(where: string, message: string) {
    super(`${where}: ${message}`);
    this.name = "LexiconShapeError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringAt(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new LexiconShapeError(where, `${key} must be a string`);
  return value;
}

function optionalStringAt(
  record: Record<string, unknown>,
  key: string,
  where: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new LexiconShapeError(where, `${key} must be a string`);
  return value;
}

function stringListAt(record: Record<string, unknown>, key: string, where: string): string[] {
  const value = record[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new LexiconShapeError(where, `${key} must be a list of strings`);
  }
  return value;
}

function optionalListAt<T>(
  record: Record<string, unknown>,
  key: string,
  where: string,
  parse: (item: unknown, at: string) => T,
): T[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new LexiconShapeError(where, `${key} must be a list`);
  return value.map((item, i) => parse(item, `${where} ${key}[${i}]`));
}

function asRecordValue(value: unknown, where: string): RecordValue {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) return value.map((v, i) => asRecordValue(v, `${where}[${i}]`));
  if (isRecord(value)) {
    const out: { [key: string]: RecordValue } = {};
    for (const [k, v] of Object.entries(value)) out[k] = asRecordValue(v, `${where}.${k}`);
    return out;
  }
  throw new LexiconShapeError(where, "unsupported value");
}

/** An object-valued key kept whole, in file order. Empty when the key is absent. */
function fieldsAt(record: Record<string, unknown>, key: string, where: string): Fields {
  const value = record[key];
  if (value === undefined) return {};
  if (!isRecord(value)) throw new LexiconShapeError(where, `${key} must be an object`);
  const fields: Fields = {};
  for (const [k, v] of Object.entries(value)) fields[k] = asRecordValue(v, `${where}.${key}.${k}`);
  return fields;
}

/** Every key not in `known`, kept in file order. */
function restOf(
  value: Record<string, unknown>,
  known: Set<string>,
  where: string,
): Fields {
  const record: Fields = {};
  for (const [key, v] of Object.entries(value)) {
    if (!known.has(key)) record[key] = asRecordValue(v, `${where}.${key}`);
  }
  return record;
}

function parseRejected(value: unknown, where: string): DocumentRejectedAlternative[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new LexiconShapeError(where, "rejected must be a list");
  return value.map((entry, i) => {
    const at = `${where}.rejected[${i}]`;
    if (!isRecord(entry)) throw new LexiconShapeError(at, "must be an object");
    return {
      alternative: stringAt(entry, "alternative", at),
      because: stringAt(entry, "because", at),
    };
  });
}

function parseConcept(value: unknown, where: string): DocumentConcept {
  if (!isRecord(value)) throw new LexiconShapeError(where, "must be an object");
  const name = stringAt(value, "name", where);
  const at = `${where} (${name})`;
  const concept: DocumentConcept = {
    name,
    definition: stringAt(value, "definition", at),
    aliases: stringListAt(value, "aliases", at),
    instances: stringListAt(value, "instances", at),
    rejected: parseRejected(value["rejected"], at),
    not_to_be_confused_with: stringListAt(value, "not_to_be_confused_with", at),
    properties: fieldsAt(value, "properties", at),
    related: stringListAt(value, "related", at),
    open_questions: stringListAt(value, "open_questions", at),
    detail: fieldsAt(value, "detail", at),
    provenance: fieldsAt(value, "provenance", at),
    record: restOf(value, CONCEPT_KEYS, at),
  };
  const status = optionalStringAt(value, "status", at);
  if (status !== undefined) concept.status = status;
  return concept;
}

function parseRejectedName(value: unknown, where: string): DocumentRejectedName {
  if (!isRecord(value)) throw new LexiconShapeError(where, "must be an object");
  const rejected: DocumentRejectedName = {
    concept: stringAt(value, "concept", where),
    because: stringAt(value, "because", where),
  };
  const decidedBy = optionalStringAt(value, "decided_by", where);
  if (decidedBy !== undefined) rejected.decided_by = decidedBy;
  return rejected;
}

function parseTrustLevel(value: unknown, where: string): DocumentTrustLevel {
  if (!isRecord(value)) throw new LexiconShapeError(where, "must be an object");
  return { name: stringAt(value, "name", where), meaning: stringAt(value, "meaning", where) };
}

function parseRuling(value: unknown, where: string): Ruling {
  if (!isRecord(value)) throw new LexiconShapeError(where, "must be an object");
  const ruling: Ruling = { term: stringAt(value, "term", where), ruling: stringAt(value, "ruling", where) };
  const decidedBy = optionalStringAt(value, "decided_by", where);
  if (decidedBy !== undefined) ruling.decided_by = decidedBy;
  return ruling;
}

function parseOverload(value: unknown, where: string): Overload {
  if (!isRecord(value)) throw new LexiconShapeError(where, "must be an object");
  const overload: Overload = {
    term: stringAt(value, "term", where),
    senses: stringListAt(value, "senses", where),
  };
  for (const key of ["where", "ruling"] as const) {
    const v = optionalStringAt(value, key, where);
    if (v !== undefined) overload[key] = v;
  }
  return overload;
}

/**
 * Parse one lexicon file strictly into the document model. Refuses with a
 * located message rather than accepting a shape it does not understand.
 */
export function parseLexiconDocument(input: unknown, where: string): LexiconDocument {
  if (!isRecord(input)) throw new LexiconShapeError(where, "lexicon must be an object");
  const version = input["version"];
  if (typeof version !== "number") throw new LexiconShapeError(where, "version must be a number");
  const conceptsRaw = input["concepts"];
  if (!Array.isArray(conceptsRaw)) throw new LexiconShapeError(where, "concepts must be a list");
  const metaphorsRaw = input["metaphors"] ?? {};
  if (!isRecord(metaphorsRaw)) throw new LexiconShapeError(where, "metaphors must be an object");
  const metaphors: Metaphors = {};
  for (const [k, v] of Object.entries(metaphorsRaw)) {
    if (typeof v !== "string") throw new LexiconShapeError(where, `metaphors.${k} must be a string`);
    metaphors[k] = v;
  }
  const lexicon: LexiconDocument = {
    version,
    concepts: conceptsRaw.map((c, i) => parseConcept(c, `${where} concepts[${i}]`)),
    metaphors,
    record: restOf(input, LEXICON_KEYS, where),
  };
  for (const key of ["project", "status", "purpose", "source", "completed"] as const) {
    const v = optionalStringAt(input, key, where);
    if (v !== undefined) lexicon[key] = v;
  }
  if (input["shape"] !== undefined) lexicon.shape = fieldsAt(input, "shape", where);
  const rejectedNames = optionalListAt(input, "rejected", where, parseRejectedName);
  if (rejectedNames !== undefined) lexicon.rejected_names = rejectedNames;
  const retired = optionalListAt(input, "retired", where, parseConcept);
  if (retired !== undefined) lexicon.retired = retired;
  const trustLevels = optionalListAt(input, "trust_levels", where, parseTrustLevel);
  if (trustLevels !== undefined) lexicon.trust_levels = trustLevels;
  const rulings = optionalListAt(input, "rulings", where, parseRuling);
  if (rulings !== undefined) lexicon.rulings = rulings;
  const overloads = optionalListAt(input, "candidate_overloads", where, parseOverload);
  if (overloads !== undefined) lexicon.candidate_overloads = overloads;
  const uncertain = optionalListAt(input, "uncertain", where, parseRuling);
  if (uncertain !== undefined) lexicon.uncertain = uncertain;
  return lexicon;
}
