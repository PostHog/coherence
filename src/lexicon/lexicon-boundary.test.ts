import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { closureOf } from "../enforcement/code-fingerprint.ts";
import { parseSpec } from "../spec/grammar.ts";
import { COHERENCE_LEXICON } from "./index.ts";
import { WELL_KNOWN_FILE } from "./well-known.ts";

const LEXICON_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(LEXICON_DIR, "..");
const REPO_ROOT = resolve(SRC_DIR, "..");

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

function walkTs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "fixtures" || entry.name === "dist") return [];
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walkTs(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

const HEAVY_LEXICON_MODULES = new Set([
  "work.ts",
  "check.ts",
  "lexicon-coverage.ts",
  "vocabulary-state.ts",
  "lexicon-cli.ts",
  "lexicon-maintain.ts",
  "lexicon-baseline.ts",
  "lexicon-similarity.ts",
  "scan-cache.ts",
  "stoplist.ts",
  "nomination.ts",
  "well-known.ts",
]);

/** Derive allowed external component folders for `src/lexicon` directly from declared `## layers` and `layer:` specs (no hand list, no git). */
function allowedExternalFolders(): Set<string> {
  const entry = parseSpec(readFileSync(join(REPO_ROOT, "Coherence.spec.md"), "utf8"), "Coherence.spec.md");
  const layers = new Map((entry.layers ?? []).map((l) => [l.name, new Set([l.name, ...l.allows])]));
  const lexiconSpec = parseSpec(readFileSync(join(LEXICON_DIR, "Lexicon.spec.md"), "utf8"), "src/lexicon/Lexicon.spec.md");
  assert.ok(lexiconSpec.layer !== undefined, "Lexicon.spec.md must declare layer:");
  const mayImportLayers = layers.get(lexiconSpec.layer);
  assert.ok(mayImportLayers !== undefined, `Coherence.spec.md must declare layer ${lexiconSpec.layer}`);
  const allowed = new Set<string>();
  for (const dir of readdirSync(SRC_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const folder = join(SRC_DIR, dir.name);
    const specFile = readdirSync(folder).find((f) => f.endsWith(".spec.md"));
    if (specFile === undefined) continue;
    const parsed = parseSpec(readFileSync(join(folder, specFile), "utf8"), `src/${dir.name}/${specFile}`);
    if (parsed.layer !== undefined && mayImportLayers.has(parsed.layer)) allowed.add(dir.name);
  }
  return allowed;
}

test("src/lexicon/ stays inside layer engines, keeps collectFiles and heavy modules off the light hook path, carries no dead surface exports, resolves its shipped data files, refuses missing fingerprint entries, and breaks no bench imports", async () => {
  // 1. Declared-layer boundary check derived from Coherence.spec.md + component specs (zero hand list).
  const allowedDirs = allowedExternalFolders();
  const files = readdirSync(LEXICON_DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
  assert.ok(files.includes("index.ts") && files.includes("work.ts") && files.includes("lexicon.ts") && files.includes("check.ts"));
  const violations: string[] = [];
  for (const name of files) {
    for (const spec of specifiersOf(readFileSync(join(LEXICON_DIR, name), "utf8"))) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("./")) {
        if (spec === "./index.ts" || spec === "./work.ts") violations.push(`${name} -> ${spec} (internal import of exposed surface)`);
        continue;
      }
      if (!spec.startsWith("../")) continue; // optional peer dependency such as node-llama-cpp
      const target = relative(SRC_DIR, resolve(LEXICON_DIR, spec)).replace(/\\/g, "/");
      const top = target.split("/")[0] ?? "";
      if (!allowedDirs.has(top)) violations.push(`${name} -> ${spec} (resolves to src/${target}, outside declared layer bounds)`);
    }
  }
  assert.deepEqual(violations, [], "every src/lexicon/ module must stay within its declared layer bounds and never import ./index.ts or ./work.ts");

  // 2. Real runtime export inspection on both exposed surfaces (defeats `export * from "./check.ts"`).
  const lightMod = (await import("./index.ts")) as Record<string, unknown>;
  const workMod = (await import("./work.ts")) as Record<string, unknown>;
  for (const [surface, mod] of [["src/lexicon/index.ts", lightMod], ["src/lexicon/work.ts", workMod]] as const) {
    assert.equal("collectFiles" in mod, false, `${surface} must not export the protected collectFiles symbol`);
    assert.equal("readCorpus" in mod, false, `${surface} must not export readCorpus`);
  }

  // Every runtime value exported by index.ts or work.ts must be used by at least one caller outside src/lexicon/.
  const externalFiles = [
    ...walkTs(SRC_DIR).filter((f) => !relative(SRC_DIR, f).startsWith("lexicon" + "/") && !relative(SRC_DIR, f).startsWith("lexicon" + "\\")),
    ...walkTs(join(REPO_ROOT, "bench")),
  ];
  const externalCorpus = externalFiles.map((f) => readFileSync(f, "utf8")).join("\n");
  const unusedExports: string[] = [];
  for (const [surface, mod] of [["src/lexicon/index.ts", lightMod], ["src/lexicon/work.ts", workMod]] as const) {
    for (const key of Object.keys(mod)) {
      if (!new RegExp(`\\b${key}\\b`).test(externalCorpus)) unusedExports.push(`${surface}:${key}`);
    }
  }
  assert.deepEqual(unusedExports, [], "exposed lexicon surfaces must carry no dead value re-exports unused outside src/lexicon/");

  // 3. Real runtime module load-set check in a fresh Node process:
  //    a no-write PreToolUse hook must load zero heavy lexicon modules,
  //    and hook-command.ts must load zero lexicon modules.
  const dir = mkdtempSync(join(tmpdir(), "coherence-lexicon-load-"));
  try {
    const preToolProbe = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, next) {
          const res = next(specifier, context);
          if (res.url && res.url.includes("/src/lexicon/")) loaded.push(res.url.split("/src/lexicon/")[1]);
          return res;
        }
      });
      const { runHook } = await import(${JSON.stringify(join(SRC_DIR, "lifecycle", "hook.ts"))});
      await runHook("PreToolUse", { cwd: ${JSON.stringify(dir)}, session_id: "probe", tool_name: "Read", tool_input: { file_path: "a.ts" } }, ${JSON.stringify(dir)});
      process.stdout.write(JSON.stringify([...new Set(loaded)].sort()));
    `;
    const r1 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", preToolProbe], { encoding: "utf8" });
    assert.equal(r1.status, 0, r1.stderr);
    const loadedPreTool = JSON.parse(r1.stdout) as string[];
    const heavyLoaded = loadedPreTool.filter((m) => HEAVY_LEXICON_MODULES.has(m));
    assert.deepEqual(heavyLoaded, [], `no-write PreToolUse must load zero heavy lexicon modules; loaded: ${loadedPreTool.join(", ")}`);

    const hookCmdProbe = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, next) {
          const res = next(specifier, context);
          if (res.url && res.url.includes("/src/lexicon/")) loaded.push(res.url.split("/src/lexicon/")[1]);
          return res;
        }
      });
      await import(${JSON.stringify(join(SRC_DIR, "lifecycle", "hook-command.ts"))});
      process.stdout.write(JSON.stringify([...new Set(loaded)].sort()));
    `;
    const r2 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", hookCmdProbe], { encoding: "utf8" });
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(JSON.parse(r2.stdout), [], "hook-command.ts must load zero lexicon modules");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. Shipped data files exist on disk, and closureOf refuses missing cache-key entries.
  assert.ok(existsSync(COHERENCE_LEXICON), `COHERENCE_LEXICON must resolve to an existing file: ${COHERENCE_LEXICON}`);
  assert.ok(existsSync(WELL_KNOWN_FILE), `WELL_KNOWN_FILE must resolve to an existing file: ${WELL_KNOWN_FILE}`);
  assert.throws(() => closureOf(["lexicon/does-not-exist.ts"]), /entry not found/, "closureOf must refuse a missing entry path rather than silently dropping it");

  // 5. Every relative import into src/ from bench/**/*.ts resolves to an existing file on disk.
  const brokenBench: string[] = [];
  for (const file of walkTs(join(REPO_ROOT, "bench"))) {
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      if (target.startsWith(SRC_DIR + "/") || target.startsWith(SRC_DIR + "\\")) {
        if (!existsSync(target)) brokenBench.push(`${relative(REPO_ROOT, file)} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(brokenBench, [], "every relative src/ import in bench/**/*.ts must resolve to an existing file");
});
