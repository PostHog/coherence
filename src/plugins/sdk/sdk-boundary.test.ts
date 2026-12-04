import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CORE_SPECIFIER, PACKAGE_SPECIFIER } from "./eject.ts";

const SDK_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(SDK_DIR, "..", "..");
const REPO_DIR = resolve(SRC_DIR, "..");

function walkTs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "fixtures" || entry.name === "node_modules") return [];
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walkTs(full) : full.endsWith(".ts") ? [full] : [];
  });
}

test("src/plugins/sdk/ stays in composers, has zero lower-layer static importers, and stays wired to package.json, tsconfig, build shim, and registry", () => {
  // 1. No production module outside src/plugins/sdk/, src/cli.ts, or composers statically imports src/plugins/sdk/.
  const lowerImporters: string[] = [];
  for (const file of walkTs(SRC_DIR)) {
    if (/\.(?:test|e2e)\.ts$|-fixture\.ts$/.test(file)) continue;
    const rel = relative(SRC_DIR, file).replace(/\\/g, "/");
    if (rel === "cli.ts" || rel.startsWith("plugins/sdk/") || rel.startsWith("plugins/check/") || rel.startsWith("lifecycle/") || rel.startsWith("scaffold/") || rel.startsWith("readings/scope/")) continue;
    const text = readFileSync(file, "utf8");
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    for (const m of stripped.matchAll(/^(?:import|export)\s+(?:type\s+)?(?:[^;]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm)) {
      const spec = m[1] ?? m[2] ?? "";
      if (spec.includes("plugins/sdk") || spec.includes("./sdk/")) {
        lowerImporters.push(`${rel} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(lowerImporters, [], "no core, substrate, or engine module may import src/plugins/sdk/");

  // 2. package.json ./plugin export and tsconfig.plugin-types.json both target src/plugins/sdk/api.ts.
  const pkg = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")) as { exports: Record<string, { types?: string; default?: string }> };
  assert.deepEqual(pkg.exports["./plugin"], { types: "./dist/plugins/sdk/api.d.ts", default: "./dist/plugins/sdk/api.js" });
  const tsconfig = JSON.parse(readFileSync(join(REPO_DIR, "tsconfig.plugin-types.json"), "utf8")) as { include: string[] };
  assert.deepEqual(tsconfig.include, ["src/plugins/sdk/api.ts"]);

  // 3. src/build.ts emits the backwards-compatible dist/plugins/api.{js,d.ts} re-export shims.
  const buildText = readFileSync(join(SRC_DIR, "build.ts"), "utf8");
  assert.match(buildText, /join\(dist,\s*"plugins",\s*"api\.js"\)/, "build.ts must emit dist/plugins/api.js shim");
  assert.match(buildText, /join\(dist,\s*"plugins",\s*"api\.d\.ts"\)/, "build.ts must emit dist/plugins/api.d.ts shim");

  // 4. src/plugins/registry.ts resolves THIS_INTERFACE to ./sdk/api and redirects both new and legacy dist specifiers.
  const registryText = readFileSync(join(SRC_DIR, "plugins", "registry.ts"), "utf8");
  assert.match(registryText, /new URL\(`\.\/sdk\/api\$\{/, "registry.ts THIS_INTERFACE must point at ./sdk/api");
  assert.ok(registryText.includes('"@posthog/coherence/dist/plugins/sdk/api.js"'), "registry.ts must redirect the SDK dist specifier");
  assert.ok(registryText.includes('"@posthog/coherence/dist/plugins/api.js"'), "registry.ts must keep redirecting the legacy dist specifier");

  // 5. eject.ts rewrites CORE_SPECIFIER to PACKAGE_SPECIFIER.
  assert.equal(CORE_SPECIFIER, "../../src/plugins/sdk/api.ts");
  assert.equal(PACKAGE_SPECIFIER, "@posthog/coherence/plugin");
});
