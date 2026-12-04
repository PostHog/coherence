import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COHERENCE_LEXICON, WELL_KNOWN_FILE } from "./index.ts";

const LEXICON_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(LEXICON_DIR, "..");

/** Every static or dynamic import/export-from specifier in a TypeScript file. */
function specifiersOf(text: string): string[] {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const out: string[] = [];
  for (const m of stripped.matchAll(/^(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm)) {
    const spec = m[1] ?? m[2];
    if (spec !== undefined) out.push(spec);
  }
  return out;
}

const ALLOWED_EXTERNAL_DIRS = new Set(["core", "adapters", "plugins", "journal", "enforcement"]);

test("src/lexicon/ stays inside layer engines, keeps collectFiles and lexicon-similarity out of index.ts, and resolves its shipped data files", () => {
  const files = readdirSync(LEXICON_DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
  assert.ok(files.includes("index.ts") && files.includes("lexicon.ts") && files.includes("check.ts"));

  const violations: string[] = [];
  for (const name of files) {
    const file = join(LEXICON_DIR, name);
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("./")) {
        if (spec === "./index.ts") violations.push(`${name} -> ${spec} (internal import of barrel)`);
        continue;
      }
      if (!spec.startsWith("../")) continue; // optional peer dependency such as node-llama-cpp
      const target = relative(SRC_DIR, resolve(LEXICON_DIR, spec)).replace(/\\/g, "/");
      const top = target.split("/")[0] ?? "";
      if (!ALLOWED_EXTERNAL_DIRS.has(top)) {
        violations.push(`${name} -> ${spec} (resolves to src/${target}, outside engines/substrate/core)`);
      }
    }
  }
  assert.deepEqual(violations, [], "every src/lexicon/ module stays inside layer engines and never imports upward or cycles into ./index.ts");

  const indexCode = readFileSync(join(LEXICON_DIR, "index.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  assert.doesNotMatch(indexCode, /\bcollectFiles\b/, "src/lexicon/index.ts must not re-export the protected collectFiles symbol");
  assert.doesNotMatch(indexCode, /lexicon-similarity\.ts/, "src/lexicon/index.ts must not eagerly import optional lexicon-similarity.ts");

  assert.ok(existsSync(COHERENCE_LEXICON), `COHERENCE_LEXICON must resolve to an existing file: ${COHERENCE_LEXICON}`);
  assert.ok(existsSync(WELL_KNOWN_FILE), `WELL_KNOWN_FILE must resolve to an existing file: ${WELL_KNOWN_FILE}`);
});
