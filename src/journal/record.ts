/**
 * Journal record id minter (behind the `one id minter` chokepoint:
 * `protects: recordId`, `chokepoint: head in verbs.ts`) plus re-exports of
 * the pure record types and helpers from `src/records/pure.ts`.
 */

import { createHash } from "node:crypto";
import { isKind, KINDS, WORK_KINDS, type Kind, type WorkKind } from "../records/pure.ts";

export * from "../records/pure.ts";

/**
 * An id is the kind's prefix and eight hex digits of a hash over session,
 * time, and text. Two writers in different sessions never collide; one writer
 * never collides with itself unless it writes the same text twice in the same
 * millisecond, which is the same record.
 */
export function recordId(kind: Kind | WorkKind, session: string, at: string, text: string): string {
  const digest = createHash("sha256").update(`${session}\n${at}\n${text}`).digest("hex");
  const prefix = isKind(kind) ? KINDS[kind] : WORK_KINDS[kind];
  return `${prefix}-${digest.slice(0, 8)}`;
}
