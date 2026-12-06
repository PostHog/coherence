import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnforcementConfig } from "../../records/index.ts";
import { mirrorsRuleFiles } from "../../plugins/languages.ts";

const CORE_RULE_MODULES = ["mirrors", "restatements", "predicates", "rarity", "migrations", "motifs", "model", "advice", "import-scan"] as const;

/**
 * The rules a mirror reading applies for `root`, as a digest of the core
 * modules plus every active language plugin's Mirrors extractor/advice modules
 * and active Mirrors provider/extender modules: changing an extractor or
 * swapping a provider changes the digest so `--base` compares like with like
 * and `--refresh` re-runs.
 */
export function rulesDigest(root?: string, options?: { register?: boolean }): string {
  if (root !== undefined && options?.register !== false) {
    try {
      readEnforcementConfig(root);
    } catch {
      // Unreadable config falls back to bundled defaults.
    }
  }
  const here = fileURLToPath(import.meta.url);
  const hash = createHash("sha256");
  for (const name of CORE_RULE_MODULES) hash.update(readFileSync(join(dirname(here), `${name}${extname(here)}`)));
  for (const file of mirrorsRuleFiles(root)) {
    hash.update("\0");
    try {
      hash.update(readFileSync(file));
    } catch {
      hash.update(file);
    }
  }
  return hash.digest("hex").slice(0, 12);
}
