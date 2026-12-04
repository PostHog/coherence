import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PACKAGE_ROOT } from "../core/index.ts";
import { parseSpec } from "../spec/grammar.ts";
import { adapterCode } from "./kept-answers.ts";

const STRUCTURE_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(STRUCTURE_DIR, "..");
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

/** Collect exported identifiers actually imported or re-exported from `targetAbs` across external files (handles static `import { a, b as c }`, `export { a }`, and `const { a } = await import(...)`). */
function importedNamesFor(externalFiles: readonly string[], targetAbs: string): Set<string> {
  const used = new Set<string>();
  const addBindingList = (body: string): void => {
    for (const part of body.split(",")) {
      const cleaned = part.replace(/\btype\s+/g, "").trim();
      if (cleaned === "") continue;
      // Static: `orig as alias`; destructuring: `orig: alias` or `orig = default`.
      const name = cleaned.split(/\s+as\s+|:|=/)[0]?.trim();
      if (name !== undefined && /^[A-Za-z_$][\w$]*$/.test(name)) used.add(name);
    }
  };
  for (const file of externalFiles) {
    const dir = dirname(file);
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    // Static import/export-from with named braces
    for (const m of text.matchAll(/^(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/gm)) {
      const spec = m[2]!;
      if (!spec.startsWith(".")) continue;
      if (resolve(dir, spec) === targetAbs) addBindingList(m[1]!);
    }
    // Dynamic `const { a, b } = await import("...")` or destructured Promise.all([... import("...")])
    for (const m of text.matchAll(/(?:const|let)\s+\{([^}]*)\}\s*=\s*await\s+import\(\s*["']([^"']+)["']\s*\)/g)) {
      const spec = m[2]!;
      if (!spec.startsWith(".")) continue;
      if (resolve(dir, spec) === targetAbs) addBindingList(m[1]!);
    }
    // Promise.all tuple destructuring: `const [..., { a, b }] = await Promise.all([... import("...")])`
    for (const m of text.matchAll(/Promise\.all\(\s*\[([\s\S]{0,400}?)\]\s*\)/g)) {
      const imports = [...m[1]!.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((x) => x[1]!);
      const idx = imports.findIndex((s) => s.startsWith(".") && resolve(dir, s) === targetAbs);
      if (idx === -1) continue;
      // Match either `const [a, b] = await Promise.all(...)` before or `.then(([a, b]) => ...)` after.
      const before = text.slice(Math.max(0, m.index! - 260), m.index!);
      const after = text.slice(m.index! + m[0].length, m.index! + m[0].length + 260);
      const lhs = /(?:const|let)\s+\[([^\]]+)\]\s*=\s*await\s*$/.exec(before)?.[1] ?? /^\s*\.then\(\s*\(\s*\[([^\]]+)\]/.exec(after)?.[1];
      if (lhs === undefined) continue;
      const slots = [...lhs.matchAll(/\{([^}]*)\}/g)];
      const slot = slots[idx]?.[1];
      if (slot !== undefined) addBindingList(slot);
    }
  }
  return used;
}

/** Derive allowed external component folders for `src/structure` directly from declared `## layers` and `layer:` specs (no hand list). */
function allowedExternalFolders(): Set<string> {
  const entry = parseSpec(readFileSync(join(REPO_ROOT, "Coherence.spec.md"), "utf8"), "Coherence.spec.md");
  const layers = new Map((entry.layers ?? []).map((l) => [l.name, new Set([l.name, ...l.allows])]));
  const structureSpec = parseSpec(readFileSync(join(STRUCTURE_DIR, "Structure.spec.md"), "utf8"), "src/structure/Structure.spec.md");
  assert.ok(structureSpec.layer !== undefined, "Structure.spec.md must declare layer:");
  const mayImportLayers = layers.get(structureSpec.layer);
  assert.ok(mayImportLayers !== undefined, `Coherence.spec.md must declare layer ${structureSpec.layer}`);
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

test("src/structure/ stays inside layer engines, keeps pure.ts free of node:* imports, keeps refresh.ts light, carries no dead surface exports, stays off tool hook paths, uses PACKAGE_ROOT, resolves adapterCode closure, and breaks no bench imports", async () => {
  // 1. Declared-layer boundary check derived from Coherence.spec.md + component specs (zero hand list).
  const allowedDirs = allowedExternalFolders();
  const files = readdirSync(STRUCTURE_DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
  assert.ok(files.includes("index.ts") && files.includes("pure.ts") && files.includes("refresh.ts") && files.includes("component-interfaces.ts") && files.includes("kept-answers.ts"));
  const violations: string[] = [];
  for (const name of files) {
    const text = readFileSync(join(STRUCTURE_DIR, name), "utf8");
    // Ban depth-counted package roots inside src/structure/: route through PACKAGE_ROOT from src/core/index.ts.
    if (/fileURLToPath\(\s*import\.meta\.url\s*\)/.test(text) && /resolve\([^)]*["']\.\.["']/.test(text)) {
      violations.push(`${name} computes a depth-counted root via import.meta.url; use PACKAGE_ROOT from ../core/index.ts`);
    }
    for (const spec of specifiersOf(text)) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("./")) {
        if (spec === "./index.ts" || spec === "./pure.ts") violations.push(`${name} -> ${spec} (internal import of exposed surface)`);
        if (spec === "./refresh.ts" && name !== "kept-answers.ts") violations.push(`${name} -> ${spec} (unexpected internal import of refresh surface)`);
        continue;
      }
      if (!spec.startsWith("../")) continue;
      const target = relative(SRC_DIR, resolve(STRUCTURE_DIR, spec)).replace(/\\/g, "/");
      const top = target.split("/")[0] ?? "";
      if (!allowedDirs.has(top)) violations.push(`${name} -> ${spec} (resolves to src/${target}, outside declared layer bounds)`);
    }
  }
  assert.deepEqual(violations, [], "every src/structure/ module must stay within its declared layer bounds, avoid depth-counted roots, and never import ./index.ts or ./pure.ts");

  // 2. Transitive runtime closure of src/structure/pure.ts carries zero node:* built-ins (browser-bundle safe).
  const seen = new Set<string>();
  const queue = [join(STRUCTURE_DIR, "pure.ts")];
  const nodeLeaks: string[] = [];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
    const runtimeText = text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
      .replace(/^(?:import|export)\s+type\s+[^;]*;$/gm, "");
    for (const spec of specifiersOf(runtimeText)) {
      if (spec.startsWith("node:")) {
        nodeLeaks.push(`${rel} -> ${spec}`);
        continue;
      }
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      if (existsSync(target)) queue.push(target);
    }
  }
  assert.deepEqual(nodeLeaks, [], "src/structure/pure.ts and its transitive runtime closure must import zero node:* built-ins");

  // 3. src/structure/refresh.ts stays light: imports zero heavy structure modules.
  const refreshSpecs = specifiersOf(readFileSync(join(STRUCTURE_DIR, "refresh.ts"), "utf8"));
  assert.deepEqual(
    refreshSpecs.filter((s) => s.startsWith("./")),
    [],
    "src/structure/refresh.ts must stay lightweight and import no sibling structure modules",
  );

  // 4. Every runtime value exported by index.ts, pure.ts, or refresh.ts must be imported by at least one caller outside src/structure/.
  const pureMod = (await import("./pure.ts")) as Record<string, unknown>;
  const indexMod = (await import("./index.ts")) as Record<string, unknown>;
  const refreshMod = (await import("./refresh.ts")) as Record<string, unknown>;
  const externalFiles = [
    ...walkTs(SRC_DIR).filter((f) => !relative(SRC_DIR, f).startsWith("structure" + "/") && !relative(SRC_DIR, f).startsWith("structure" + "\\")),
    ...walkTs(join(REPO_ROOT, "bench")),
  ];
  const unusedExports: string[] = [];
  for (const [surface, file, mod] of [
    ["src/structure/pure.ts", join(STRUCTURE_DIR, "pure.ts"), pureMod],
    ["src/structure/index.ts", join(STRUCTURE_DIR, "index.ts"), indexMod],
    ["src/structure/refresh.ts", join(STRUCTURE_DIR, "refresh.ts"), refreshMod],
  ] as const) {
    const imported = importedNamesFor(externalFiles, file);
    for (const key of Object.keys(mod)) {
      if (!imported.has(key)) unusedExports.push(`${surface}:${key}`);
    }
  }
  assert.deepEqual(unusedExports, [], "exposed structure surfaces must carry no dead value re-exports unused by actual imports outside src/structure/");

  // 5. Real runtime module load-set check in a fresh Node process inside an adopted fixture project:
  //    PreToolUse (Read + Edit), PostToolUse (Read + Edit), and hook-command.ts must load zero modules from src/structure/.
  const dir = mkdtempSync(join(tmpdir(), "coherence-structure-load-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "coherence.config.json"), JSON.stringify({ name: "fixture", language: "typescript" }));
    writeFileSync(join(dir, "Fixture.spec.md"), "# Fixture\n\nA fixture component.\n\n## invariants\n");
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");

    const toolHookProbe = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, next) {
          const res = next(specifier, context);
          if (res.url && res.url.includes("/src/structure/")) loaded.push(res.url.split("/src/structure/")[1]);
          return res;
        }
      });
      const { runHook } = await import(${JSON.stringify(join(SRC_DIR, "lifecycle", "hook.ts"))});
      const dir = ${JSON.stringify(dir)};
      const file = ${JSON.stringify(join(dir, "src", "a.ts"))};
      const opts = { warm: () => false, door: async (_r, fn) => fn(undefined, undefined, "probe") };
      await runHook("PreToolUse", { cwd: dir, session_id: "probe", tool_name: "Read", tool_input: { file_path: file } }, dir, opts);
      await runHook("PreToolUse", { cwd: dir, session_id: "probe", tool_name: "Edit", tool_input: { file_path: file, old_string: "1", new_string: "2" } }, dir, opts);
      await runHook("PostToolUse", { cwd: dir, session_id: "probe", tool_name: "Read", tool_input: { file_path: file } }, dir, opts);
      await runHook("PostToolUse", { cwd: dir, session_id: "probe", tool_name: "Edit", tool_input: { file_path: file } }, dir, opts);
      process.stdout.write(JSON.stringify([...new Set(loaded)].sort()));
    `;
    const r1 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", toolHookProbe], { encoding: "utf8" });
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(JSON.parse(r1.stdout), [], "PreToolUse and PostToolUse (Read + Edit) in an adopted project must load zero src/structure/ modules");

    const hookCmdProbe = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, next) {
          const res = next(specifier, context);
          if (res.url && res.url.includes("/src/structure/")) loaded.push(res.url.split("/src/structure/")[1]);
          return res;
        }
      });
      await import(${JSON.stringify(join(SRC_DIR, "lifecycle", "hook-command.ts"))});
      process.stdout.write(JSON.stringify([...new Set(loaded)].sort()));
    `;
    const r2 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", hookCmdProbe], { encoding: "utf8" });
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(JSON.parse(r2.stdout), [], "hook-command.ts must load zero src/structure/ modules");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 6. PACKAGE_ROOT resolves package.json and kept-answers.ts adapterCode() resolves cleanly through closureOf.
  assert.ok(existsSync(join(PACKAGE_ROOT, "package.json")), `PACKAGE_ROOT must hold package.json: ${PACKAGE_ROOT}`);
  const code = adapterCode();
  assert.ok(code.length > 0 && code.every((f) => existsSync(f)), "adapterCode() must resolve existing files via closureOf");

  // 7. Every relative import into src/ from bench/**/*.ts resolves to an existing file on disk.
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
