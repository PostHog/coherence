/**
 * Lightweight regular-expression and `===`-chain helpers for exact pattern
 * restatements, alternation context, and `===`-chain-vs-named-set matching.
 *
 * Replaces the 609-line custom regex AST/NFA/probe engine for maintainability
 * while keeping exact regex-source matching and `===` chains against named sets
 * (see journal decision to revisit if cross-form regex-vs-chain drift recurs).
 *
 * Pure and compiler-free, so write-time advice (advice.ts) can share exact
 * pattern and set-chain matching in O(1) inside the hook latency budget.
 */

/** Literal words of length >= 2 inside a list of strings (used to separate alternation context from its members). */
export function wordsIn(strings: readonly string[]): string[] {
  const out = new Set<string>();
  for (const s of strings) {
    for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) out.add(m[0]!.toLowerCase());
  }
  return [...out];
}

/**
 * Literal words carried by a regular-expression source, with character classes
 * and shorthand escapes stripped so bare syntax (`[0-9a-f]{8}`, `\s+`) yields
 * no words and never matches on syntax alone.
 */
export function regexWords(source: string): string[] {
  const stripped = source
    .replace(/\[(?:\\.|[^\]\\])*\]/g, " ")
    .replace(/\\[dDwWsSbBpPkux0-9]/g, " ")
    .replace(/\\([^A-Za-z0-9])/g, "$1");
  const out = new Set<string>();
  for (const m of stripped.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) out.add(m[0]!.toLowerCase());
  return [...out];
}

/** Canonical flag string for comparing two regular expressions regardless of flag order. */
export function normalizeFlags(flags: string): string {
  return [...new Set(flags.replace(/g/g, "").split(""))].sort().join("");
}

/** Exact lookup key for a regular expression: its source and normalized non-global flags. */
export function exactRegexKey(source: string, flags = ""): string {
  return `${source}\u0000${normalizeFlags(flags)}`;
}

/** Canonical order-independent lookup key for a set of string members. */
export function setKey(members: readonly string[]): string {
  return [...new Set(members)].sort().join("\u0000");
}

const EQ_OR_LEFT = /([\w$.]+)\s*===\s*(["'])((?:\\.|(?!\2)[^\\\n])*)\2/g;
const EQ_TERM_SRC = String.raw`[\w$.]+\s*===\s*(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')`;
const OR_CHAIN = new RegExp(`(?:${EQ_TERM_SRC}\\s*\\|\\|\\s*)+${EQ_TERM_SRC}`, "g");

/**
 * Extract contiguous `||`-joined chains of two or more `===` string-literal comparisons
 * against one receiver (including Prettier-wrapped multi-line chains, without crossing `&&`).
 */
export function equalsChainsIn(text: string): string[][] {
  const out: string[][] = [];
  for (const chain of text.matchAll(OR_CHAIN)) {
    const before = text.slice(0, chain.index).trimEnd();
    if (before.endsWith("!")) continue;
    const byReceiver = new Map<string, Set<string>>();
    for (const m of chain[0].matchAll(EQ_OR_LEFT)) {
      const receiver = m[1]!;
      let vals = byReceiver.get(receiver);
      if (vals === undefined) {
        vals = new Set();
        byReceiver.set(receiver, vals);
      }
      vals.add(m[3]!);
    }
    for (const vals of byReceiver.values()) {
      if (vals.size >= 2) out.push([...vals]);
    }
  }
  return out;
}
