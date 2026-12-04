/**
 * Pure parser and formatter for a chokepoint's `from:` scope, shared between
 * `src/records/config.ts` (Layer 1) and `src/spec/grammar.ts` (Layer 2) with
 * zero `node:*` imports.
 */

/**
 * Which references to the protected thing a chokepoint governs: every one
 * (anywhere, the default), only those from outside the component whose spec
 * holds the bullet, or only those from outside a named folder. A reference
 * the chokepoint does not govern is classed exempt and reported, never
 * dropped and never a bypass: a module boundary lets the module's own code
 * use its internals, and a narrow invariant does not.
 */
export type ChokepointFrom = "anywhere" | "outside the component" | { outside: string };

/** How a from: value is written, for the problems that name it. */
export const FROM_FORM = "anywhere, outside the component, or outside <folder>";

/** A from: value read, or undefined when it is none of the three forms. A folder is project-relative and stays under the root. */
export function parseFrom(value: string): ChokepointFrom | undefined {
  const text = value.trim().replace(/\s+/g, " ");
  if (text === "anywhere") return "anywhere";
  if (text === "outside the component") return "outside the component";
  const named = /^outside (.+)$/.exec(text);
  if (named === null) return undefined;
  const folder = named[1]!.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (folder === "" || folder === "." || folder.startsWith("/") || /\s/.test(folder)) return undefined;
  if (folder.split("/").some((segment) => segment === ".." || segment === "" || segment === ".")) return undefined;
  return { outside: folder };
}

/** A from: value as a spec writes it. */
export function fromText(from: ChokepointFrom): string {
  return typeof from === "string" ? from : `outside ${from.outside}`;
}
