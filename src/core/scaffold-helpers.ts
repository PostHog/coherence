/**
 * Pure scaffold boundary helpers (zero `node:*` imports) shared by
 * `src/scaffold/` and the plugin SDK (`src/plugins/sdk/api.ts`) without
 * pulling `src/scaffold/` into a cycle with the root component.
 */

export class ScaffoldError extends Error {}

/** The name and owners a product.yaml declares: `name: X` and `owners:` as a block or inline list. */
export function readOwners(text: string): { name: string | undefined; owners: string[] } {
  const unquote = (s: string): string => s.trim().replace(/^(["'])(.*)\1$/, "$2");
  let name: string | undefined;
  const owners: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!.replace(/\s+#.*$/, "");
    const top = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw);
    if (top === null) continue;
    if (top[1] === "name" && top[2] !== "") name = unquote(top[2]!);
    if (top[1] !== "owners") continue;
    const inline = top[2]!.trim();
    if (inline.startsWith("[")) {
      for (const item of inline.replace(/^\[|\]$/g, "").split(",")) if (unquote(item) !== "") owners.push(unquote(item));
      continue;
    }
    for (let j = i + 1; j < lines.length; j += 1) {
      const item = /^\s+-\s+(.+?)\s*$/.exec(lines[j]!.replace(/\s+#.*$/, ""));
      if (item === null) {
        if (/^\S/.test(lines[j]!)) break;
        continue;
      }
      owners.push(unquote(item[1]!));
    }
  }
  return { name, owners };
}
