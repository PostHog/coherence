import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import * as recordsIndex from "./index.ts";
import * as recordsPure from "./pure.ts";

const RECORDS_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(RECORDS_DIR, "..");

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

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "fixtures") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const ALLOWED_SUBSTRATE_PREFIXES = ["core/", "adapters/", "plugins/", "records/"];
const COMPOSER_PLUGIN_SUBCOMPONENTS = ["plugins/check/", "plugins/sdk/"];
const FORBIDDEN_READ_SURFACE_EXPORTS = [
  "appendRecord",
  "appendRecordTo",
  "appendWork",
  "appendRun",
  "appendRefutation",
  "journalDir",
  "recordId",
  "appendWhole",
  "shardFor",
  "noteRunAppend",
  "noteSitesAppend",
  "compactRecord",
  "sitesUpdates",
  "keepSaid",
];
const ALLOWED_WRITE_IMPORTERS = new Set([
  "journal/store.ts",
  "journal/work.ts",
  "enforcement/record.ts",
  "lifecycle/hook.ts",
]);

test("src/records/pure.ts bundles for the browser with zero node built-ins, exports no write chokepoint, and src/records/ imports nothing above substrate", async () => {
  const recordFiles = readdirSync(RECORDS_DIR)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .sort();
  assert.ok(recordFiles.includes("pure.ts") && recordFiles.includes("index.ts") && recordFiles.includes("write.ts"));

  // 1. Transitive closure of pure.ts contains zero node:* imports and stays within records/ and core/pure.ts.
  const visited = new Set<string>();
  const pureViolations: string[] = [];
  const walkPure = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) {
        pureViolations.push(`${relative(SRC_DIR, file)} -> ${spec}`);
        continue;
      }
      if (!spec.startsWith(".")) {
        pureViolations.push(`${relative(SRC_DIR, file)} -> ${spec}`);
        continue;
      }
      const next = resolve(dirname(file), spec);
      const rel = relative(SRC_DIR, next).replace(/\\/g, "/");
      if (!rel.startsWith("records/") && !rel.startsWith("core/")) {
        pureViolations.push(`${relative(SRC_DIR, file)} -> ${rel}`);
        continue;
      }
      walkPure(next);
    }
  };
  walkPure(join(RECORDS_DIR, "pure.ts"));
  assert.deepEqual(pureViolations, [], "src/records/pure.ts and its transitive closure must carry zero node:* imports");

  // 2. esbuild browser bundle succeeds cleanly with zero Node globals or require().
  const bundled = await esbuild
    .build({
      entryPoints: [join(RECORDS_DIR, "pure.ts")],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      metafile: true,
    })
    .finally(() => esbuild.stop());
  const inputs = Object.keys(bundled.metafile.inputs).map((p) => relative(SRC_DIR, resolve(p)).replace(/\\/g, "/"));
  assert.ok(
    inputs.length > 0 && inputs.every((p) => p.startsWith("records/") || p.startsWith("core/")),
    `browser bundle of src/records/pure.ts must stay inside src/records/ and src/core/: ${inputs.join(", ")}`,
  );
  const bundleCode = bundled.outputFiles.map((f) => f.text).join("\n");
  assert.doesNotMatch(bundleCode, /\b(?:process|Buffer)\s*\./, "browser bundle of pure.ts must not reference Node-only globals (process, Buffer)");
  assert.doesNotMatch(bundleCode, /\brequire\s*\(/, "browser bundle of pure.ts must not contain require() calls");

  // 3. Neither index.ts nor pure.ts exports any protected write chokepoint or low-level store writer.
  for (const name of FORBIDDEN_READ_SURFACE_EXPORTS) {
    assert.equal(name in recordsIndex, false, `src/records/index.ts must not export write primitive/chokepoint ${name}`);
    assert.equal(name in recordsPure, false, `src/records/pure.ts must not export write primitive/chokepoint ${name}`);
  }

  // 4. Only the audited chokepointed writers in src/ import src/records/write.ts.
  const writeCallers: string[] = [];
  for (const file of walkTs(SRC_DIR)) {
    if (/\.(?:test|e2e)\.ts$|-fixture\.ts$/.test(file)) continue;
    const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
    if (rel.startsWith("records/")) continue;
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) continue;
      const target = relative(SRC_DIR, resolve(dirname(file), spec)).replace(/\\/g, "/");
      if (target === "records/write.ts" && !ALLOWED_WRITE_IMPORTERS.has(rel)) {
        writeCallers.push(`${rel} -> ${target}`);
      }
    }
  }
  assert.deepEqual(writeCallers, [], "only the chokepointed writers may import src/records/write.ts");

  // 5. Every module under src/records/ imports only node:*, core, adapters, substrate plugins (never plugins/check or plugins/sdk), or sibling records/ files.
  const badImports: string[] = [];
  for (const name of recordFiles) {
    const file = join(RECORDS_DIR, name);
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) continue;
      if (!spec.startsWith(".")) {
        badImports.push(`${name} -> ${spec} (external package)`);
        continue;
      }
      if (spec === "./index.ts" || spec === "./write.ts") {
        badImports.push(`${name} -> ${spec} (cycles into barrel)`);
        continue;
      }
      const target = relative(SRC_DIR, resolve(RECORDS_DIR, spec)).replace(/\\/g, "/");
      if (!ALLOWED_SUBSTRATE_PREFIXES.some((prefix) => target.startsWith(prefix))) {
        badImports.push(`${name} -> ${target} (leaves core/substrate)`);
      }
      if (COMPOSER_PLUGIN_SUBCOMPONENTS.some((prefix) => target.startsWith(prefix))) {
        badImports.push(`${name} -> ${target} (upward into composer plugin sub-component)`);
      }
      if (target.startsWith("core/") && target !== "core/index.ts" && target !== "core/pure.ts") {
        badImports.push(`${name} -> ${target} (reaches past src/core exposed surface)`);
      }
    }
  }
  assert.deepEqual(badImports, [], "every src/records/ module stays within core and substrate");

  // 6. Every source path listed in run-index.ts's cache-version tables exists under src/.
  const runIndexText = readFileSync(join(RECORDS_DIR, "run-index.ts"), "utf8");
  for (const table of ["INDEX_CODE", "SITES_CODE"]) {
    const match = new RegExp(`const\\s+${table}\\s*=\\s*\\[([^\\]]+)\\]`).exec(runIndexText);
    assert.ok(match !== null, `run-index.ts declares ${table}`);
    const paths = [...match[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    assert.ok(paths.length > 0, `${table} is non-empty`);
    for (const rel of paths) {
      assert.ok(existsSync(join(SRC_DIR, rel)), `run-index.ts ${table} references missing file src/${rel}`);
    }
  }

  // 7. No non-fixture TypeScript source under src/ contains raw C0 control bytes (e.g. raw NUL 0x00) outside tab/LF/CR.
  const controlBytes: string[] = [];
  for (const file of walkTs(SRC_DIR)) {
    const buf = readFileSync(file);
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]!;
      if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
        controlBytes.push(`${relative(SRC_DIR, file).replace(/\\/g, "/")}@${i}=0x${b.toString(16).padStart(2, "0")}`);
        break;
      }
    }
  }
  assert.deepEqual(controlBytes, [], "use escape sequences (\\0, \\u001e) instead of raw control bytes in src/**/*.ts");
});
