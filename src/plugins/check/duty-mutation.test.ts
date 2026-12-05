/**
 * Mutation / refutation tests for the new `plugin check` duties (`boundaries`,
 * `mirrors`, `hooks`, `ciDelta`): proves every duty actually fails when given a
 * broken plugin (so no duty can pass tautologically).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { checkPlugin } from "./check.ts";
import { PLUGIN_API } from "../plugin.ts";
import { startParsers } from "../syntax-trees.ts";

before(async () => {
  await startParsers();
});

function makePluginFixture(manifest: Record<string, unknown>, moduleSource: string): string {
  const dir = mkdtempSync(join(tmpdir(), "coherence-duty-mutation-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ version: "0.1.0", pluginApi: PLUGIN_API, module: "./index.ts", ...manifest }, null, 2));
  writeFileSync(join(dir, "index.ts"), moduleSource);
  return dir;
}

async function dutyResult(manifest: Record<string, unknown>, moduleSource: string, dutyName: string): Promise<{ verdict: string; reason: string }> {
  const dir = makePluginFixture(manifest, moduleSource);
  try {
    const checked = await checkPlugin(dir, ".");
    const duty = checked.duties.find((d) => d.name === dutyName);
    assert.ok(duty !== undefined, `expected duty "${dutyName}" in [${checked.duties.map((d) => d.name).join(", ")}]`);
    return { verdict: duty.verdict, reason: duty.reason };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("boundaries plugin check duty fails on every broken plugin mutation (missing factory, non-object provider, bad analyze, bad checkWrites, bad checkHubContext, bad computeDelta, missing hook cache)", async () => {
  const manifest = { name: "mut-boundaries", provides: { boundaries: true } };

  const missingFactory = await dutyResult(manifest, "export default {};\n", "boundaries");
  assert.equal(missingFactory.verdict, "fail");
  assert.match(missingFactory.reason, /no boundaries factory/);

  const nonObject = await dutyResult(manifest, "export default { boundaries: () => null };\n", "boundaries");
  assert.equal(nonObject.verdict, "fail");
  assert.match(nonObject.reason, /did not return a \{ analyze/);

  const badAnalyze = await dutyResult(manifest, "export default { boundaries: () => ({ analyze: () => ({ nope: true }) }) };\n", "boundaries");
  assert.equal(badAnalyze.verdict, "fail");
  assert.match(badAnalyze.reason, /valid BoundaryReport/);

  const badCheckWrites = await dutyResult(
    manifest,
    "export default { boundaries: (ctx) => ({ ...ctx.base, checkWrites: () => 'not-an-array' }) };\n",
    "boundaries",
  );
  assert.equal(badCheckWrites.verdict, "fail");
  assert.match(badCheckWrites.reason, /BoundaryFinding\[\]/);

  const badHubContext = await dutyResult(
    manifest,
    "export default { boundaries: (ctx) => ({ ...ctx.base, checkHubContext: () => ({ not: 'array' }) }) };\n",
    "boundaries",
  );
  assert.equal(badHubContext.verdict, "fail");
  assert.match(badHubContext.reason, /HubContextNudge\[\]/);

  const badDelta = await dutyResult(
    manifest,
    "export default { boundaries: (ctx) => ({ ...ctx.base, computeDelta: () => ({ bad: true }) }) };\n",
    "boundaries",
  );
  assert.equal(badDelta.verdict, "fail");
  assert.match(badDelta.reason, /invalid BoundaryDelta/);

  const blocksCache = await dutyResult(
    manifest,
    [
      'import { mkdirSync, rmSync } from "node:fs";',
      'import { join } from "node:path";',
      "export default {",
      "  boundaries: (ctx) => ({",
      "    ...ctx.base,",
      "    analyze(root, opts) {",
      "      const report = ctx.base.analyze(root, opts);",
      '      const cacheFile = join(root, ".coherence", "cache", "boundaries.json");',
      "      rmSync(cacheFile, { recursive: true, force: true });",
      "      mkdirSync(cacheFile, { recursive: true });",
      "      return report;",
      "    },",
      "  }),",
      "};",
    ].join("\n"),
    "boundaries",
  );
  assert.equal(blocksCache.verdict, "fail");
  assert.match(blocksCache.reason, /left no hook cache/);

  const heavyImport = await dutyResult(
    manifest,
    'import "web-tree-sitter";\nexport default { boundaries: (ctx) => ctx.base };\n',
    "boundaries",
  );
  assert.equal(heavyImport.verdict, "fail");
  assert.match(heavyImport.reason, /violates hook-fast rule/);
});

test("mirrors plugin check duty fails on broken mutations (missing factory, non-object provider, malformed reading, bad advise)", async () => {
  const manifest = { name: "mut-mirrors", provides: { mirrors: true } };

  const missingFactory = await dutyResult(manifest, "export default {};\n", "mirrors");
  assert.equal(missingFactory.verdict, "fail");
  assert.match(missingFactory.reason, /no mirrors factory/);

  const nonObject = await dutyResult(manifest, "export default { mirrors: () => null };\n", "mirrors");
  assert.equal(nonObject.verdict, "fail");
  assert.match(nonObject.reason, /did not return a \{ read/);

  const badRead = await dutyResult(manifest, "export default { mirrors: () => ({ read: async () => ({ broken: true }) }) };\n", "mirrors");
  assert.equal(badRead.verdict, "fail");
  assert.match(badRead.reason, /valid MirrorReading/);

  const badAdvise = await dutyResult(
    manifest,
    "export default { mirrors: (ctx) => ({ read: ctx.base.read, advise: () => 'not-an-array' }) };\n",
    "mirrors",
  );
  assert.equal(badAdvise.verdict, "fail");
  assert.match(badAdvise.reason, /Advice\[\]/);

  const heavyImport = await dutyResult(
    manifest,
    'import "web-tree-sitter";\nexport default { mirrors: (ctx) => ctx.base };\n',
    "mirrors",
  );
  assert.equal(heavyImport.verdict, "fail");
  assert.match(heavyImport.reason, /violates hook-fast rule/);
});

test("hooks and ciDelta plugin check duties fail on broken mutations (missing factory, empty contributors, invalid contributor shape, unknown hook event, non-string ciDelta)", async () => {
  const hooksManifest = { name: "mut-hooks", contributes: { hooks: true } };

  const missingHooks = await dutyResult(hooksManifest, "export default {};\n", "hooks");
  assert.equal(missingHooks.verdict, "fail");
  assert.match(missingHooks.reason, /no hooks factory/);

  const emptyHooks = await dutyResult(hooksManifest, "export default { hooks: () => [] };\n", "hooks");
  assert.equal(emptyHooks.verdict, "fail");
  assert.match(emptyHooks.reason, /non-empty array/);

  const missingRun = await dutyResult(hooksManifest, "export default { hooks: () => [{ id: 'x', events: ['Stop'] }] };\n", "hooks");
  assert.equal(missingRun.verdict, "fail");
  assert.match(missingRun.reason, /invalid contributor/);

  const emptyId = await dutyResult(hooksManifest, "export default { hooks: () => [{ id: '', events: ['Stop'], run: () => undefined }] };\n", "hooks");
  assert.equal(emptyId.verdict, "fail");
  assert.match(emptyId.reason, /invalid contributor/);

  const unknownEvent = await dutyResult(
    hooksManifest,
    "export default { hooks: () => [{ id: 'x', events: ['NotARealEvent'], run: () => undefined }] };\n",
    "hooks",
  );
  assert.equal(unknownEvent.verdict, "fail");
  assert.match(unknownEvent.reason, /unknown hook event/);

  const heavyHooksImport = await dutyResult(
    hooksManifest,
    'import "web-tree-sitter";\nexport default { hooks: () => [{ id: "x", events: ["Stop"], run: () => undefined }] };\n',
    "hooks",
  );
  assert.equal(heavyHooksImport.verdict, "fail");
  assert.match(heavyHooksImport.reason, /violates hook-fast rule/);

  const ciManifest = { name: "mut-cidelta", contributes: { ciDelta: true } };

  const missingCi = await dutyResult(ciManifest, "export default {};\n", "ciDelta");
  assert.equal(missingCi.verdict, "fail");
  assert.match(missingCi.reason, /no ciDelta function/);

  const badCiReturn = await dutyResult(ciManifest, "export default { ciDelta: () => [123] };\n", "ciDelta");
  assert.equal(badCiReturn.verdict, "fail");
  assert.match(badCiReturn.reason, /string\[\]/);
});
