import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { notifyDefectRecorded, PACKAGE_ROOT, registerDefectObserver, writeAtomically } from "./index.ts";

const CORE_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(CORE_DIR, "..");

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

test("src/core/pure.ts carries no node:* imports, every core module stays inside Layer 0, and work-meter loads first", async () => {
  const coreFiles = readdirSync(CORE_DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
  assert.ok(coreFiles.includes("pure.ts") && coreFiles.includes("index.ts") && coreFiles.includes("work-meter.ts"));

  // 1. Transitive closure of pure.ts contains zero node:* imports and bundles cleanly for the browser with esbuild.
  const visited = new Set<string>();
  const pureNodeImports: string[] = [];
  const walkPure = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) pureNodeImports.push(`${relative(SRC_DIR, file)} -> ${spec}`);
      else if (spec.startsWith("./")) walkPure(resolve(dirname(file), spec));
      else pureNodeImports.push(`${relative(SRC_DIR, file)} -> ${spec}`);
    }
  };
  walkPure(join(CORE_DIR, "pure.ts"));
  assert.deepEqual(pureNodeImports, [], "pure.ts and its closure must carry zero node:* or external imports");
  assert.ok(!visited.has(join(CORE_DIR, "defect-observer.ts")), "stateful defect-observer.ts stays off the stateless pure.ts surface");

  const bundled = await esbuild
    .build({
      entryPoints: [join(CORE_DIR, "pure.ts")],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      metafile: true,
    })
    .finally(() => esbuild.stop());
  const inputs = Object.keys(bundled.metafile.inputs).map((p) => relative(SRC_DIR, resolve(p)).replace(/\\/g, "/"));
  assert.ok(inputs.length > 0 && inputs.every((p) => p.startsWith("core/")), `browser bundle of pure.ts must stay inside src/core/: ${inputs.join(", ")}`);
  const bundleCode = bundled.outputFiles.map((f) => f.text).join("\n");
  assert.doesNotMatch(bundleCode, /\b(?:process|Buffer)\s*\./, "browser bundle of pure.ts must not reference Node-only globals (process, Buffer)");
  assert.doesNotMatch(bundleCode, /\brequire\s*\(/, "browser bundle of pure.ts must not contain require() calls");

  // 2. Every module in src/core/ imports only node:* or sibling files inside src/core/, and never imports ./index.ts.
  const badCoreImports: string[] = [];
  for (const name of coreFiles) {
    const file = join(CORE_DIR, name);
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) continue;
      if (!spec.startsWith("./") || spec.includes("/", 2)) {
        badCoreImports.push(`${name} -> ${spec} (leaves src/core/)`);
      } else if (spec === "./index.ts") {
        badCoreImports.push(`${name} -> ${spec} (cycles into barrel and can break work-meter patch order)`);
      }
    }
  }
  assert.deepEqual(badCoreImports, [], "every src/core/ module stays inside Layer 0 and never imports ./index.ts");

  // 3. index.ts loads ./work-meter.ts as its very first static import so child_process metering installs first.
  const indexSpecs = specifiersOf(readFileSync(join(CORE_DIR, "index.ts"), "utf8"));
  assert.equal(indexSpecs[0], "./work-meter.ts", "src/core/index.ts must import ./work-meter.ts first");

  // 4. PACKAGE_ROOT resolves to the package root holding package.json.
  assert.ok(existsSync(join(PACKAGE_ROOT, "package.json")), `PACKAGE_ROOT must hold package.json: ${PACKAGE_ROOT}`);
});

test("every atomic writeFileSync + renameSync over a .tmp file in src/ passes through writeAtomically", () => {
  // Files intentionally allowed to manage their own renameSync beside writeFileSync:
  // - core/atomic-write.ts: the canonical implementation itself
  // - plugins/syntax-trees.ts: isolated parse-store writer (strict userCacheDir-only import guard + O_EXCL 0o600 fd write)
  // - lexicon/vocabulary-state.ts: swaps an entire multi-file staging directory atomically under vocabulary.lock (its files use writeKept -> writeAtomically)
  const ALLOWED = new Set(["core/atomic-write.ts", "plugins/syntax-trees.ts", "lexicon/vocabulary-state.ts"]);
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "fixtures" || entry.name === "node_modules") return [];
      const full = join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  const handRolled: string[] = [];
  for (const file of walk(SRC_DIR)) {
    if (!file.endsWith(".ts") || /\.(?:test|e2e)\.ts$|-fixture\.ts$/.test(file)) continue;
    const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
    if (ALLOWED.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    if (/\bwriteFileSync\b/.test(text) && /\brenameSync\b/.test(text) && /\.tmp\b/.test(text)) {
      handRolled.push(rel);
    }
  }
  assert.deepEqual(handRolled, [], "use writeAtomically from src/core/index.ts instead of hand-rolling writeFileSync + renameSync over .tmp");

  // Behavioral check: writes atomically, honors options, and cleans up temp file on error.
  const dir = mkdtempSync(join(tmpdir(), "coherence-atomic-"));
  try {
    const target = join(dir, "nested", "data.json");
    writeAtomically(target, '{"ok":true}\n', { dirMode: 0o700, mode: 0o600, exclusive: true });
    assert.equal(readFileSync(target, "utf8"), '{"ok":true}\n');
    assert.equal(statSync(target).mode & 0o777, 0o600);
    // Attempting to overwrite a directory triggers renameSync failure and cleans up the .tmp sibling.
    const blocker = join(dir, "as-dir");
    writeAtomically(join(blocker, "inside"), "x");
    assert.throws(() => writeAtomically(blocker, "y"));
    const leftover = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftover, [], "a failed atomic write leaves no temporary file behind");
    assert.ok(existsSync(join(blocker, "inside")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registerDefectObserver notifies subscribers in registration order, isolates errors, and supports unregistering", () => {
  const seen: string[] = [];
  const offThrow = registerDefectObserver(() => {
    throw new Error("observer failure must not break defect write");
  });
  const offA = registerDefectObserver((root, record) => {
    seen.push(`${root}:${(record as { id?: string }).id ?? ""}`);
  });
  try {
    notifyDefectRecorded("/proj", { id: "df-1" });
    assert.deepEqual(seen, ["/proj:df-1"]);
    offA();
    notifyDefectRecorded("/proj", { id: "df-2" });
    assert.deepEqual(seen, ["/proj:df-1"]);
  } finally {
    offThrow();
    offA();
  }
});
