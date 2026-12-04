/**
 * Enforcement over a small plain-JavaScript project (ES modules, `.mjs`,
 * a `jsconfig.json` with `allowJs`) written into a temporary folder: the
 * same protected symbol, chokepoint, inside reference, bypass and test
 * reference as the TypeScript fixture. Before the adapter admitted
 * JavaScript sources it walked none of these files, opened none, and the
 * first `workspace/symbol` query died with "No Project"; a `.mjs` file
 * opened as "typescript" then failed every references query with
 * "Could not find file". Here the classification, the grades and the
 * automatic refutation (whose synthetic documents must share the module's
 * extension, or the project never sees them) are pinned on JavaScript.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { TypeScriptAdapter, locateServer } from "../../plugins/typescript/typescript.ts";
import { checkChokepoint, classifySite } from "./check.ts";
import { readEnforcementConfig } from "../records/index.ts";
import { budget } from "./test-budgets.ts";

const JSCONFIG = `{ "compilerOptions": { "allowJs": true, "checkJs": false, "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "noEmit": true }, "include": ["src/**/*.mjs"] }`;

const SECRETS = `/** The protected thing. */
export const SECRET_COLUMNS = { tokens: ["token"] };

const HIDDEN = new Set(["x"]);

export function seal(pattern, row) {
  const out = { ...row };
  for (const column of SECRET_COLUMNS[pattern] ?? []) delete out[column];
  return out;
}

export function peek(pattern) {
  return HIDDEN.size + pattern.length;
}
`;

const RENDER_CLEAN = `import { seal } from "../store/secrets.mjs";

export function render(pattern, row) {
  return JSON.stringify(seal(pattern, row));
}
`;

const RENDER_BYPASS = `import { SECRET_COLUMNS, seal } from "../store/secrets.mjs";

export function render(pattern, row) {
  const sealed = seal(pattern, row);
  const leaked = SECRET_COLUMNS[pattern];
  return JSON.stringify({ sealed, leaked });
}
`;

const TEST_FILE = `import { SECRET_COLUMNS } from "../store/secrets.mjs";
export const t = SECRET_COLUMNS;
`;

const CONFIG = JSON.stringify({ language: "typescript", testDir: "__tests__" });

let root: string;
let adapter: TypeScriptAdapter;
const hint = { component: ".", testFolders: readEnforcementConfig("/nowhere").testFolders };
const serverPresent = locateServer(process.cwd()).found;

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "coherence-javascript-"));
  write("jsconfig.json", JSCONFIG);
  write("coherence.config.json", CONFIG);
  write("src/store/secrets.mjs", SECRETS);
  write("src/api/render.mjs", RENDER_BYPASS);
  write("src/__tests__/secrets.test.mjs", TEST_FILE);
  adapter = new TypeScriptAdapter(root);
});

after(async () => {
  await adapter.close();
  rmSync(root, { recursive: true, force: true });
});

test("the language server binary is found (the adapter's precondition)", () => {
  assert.ok(serverPresent, "typescript-language-server must be installed: npm install");
});

test("an adapter closed while it starts leaves no language server running", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "coherence-closing-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "tsconfig.json"), `{ "compilerOptions": { "strict": true, "noEmit": true }, "include": ["src"] }`);
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  const closing = new TypeScriptAdapter(dir);
  try {
    const starting = closing.ready();
    await closing.close();
    const state = await starting;
    assert.equal(closing.serverPid(), undefined, `a language server was started after the close: ${JSON.stringify(state)}`);
    assert.equal(state.ok, false);
  } finally {
    await closing.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plain-JavaScript project is walked, its symbols resolve, and every site is classified as in the TypeScript fixture", async () => {
  const protectedThing = (await adapter.resolve("SECRET_COLUMNS", hint)) as { ok: true; definition: import("../adapters/adapter.ts").Definition };
  const chokepoint = (await adapter.resolve("seal", hint)) as { ok: true; definition: import("../adapters/adapter.ts").Definition };
  assert.ok(protectedThing.ok, "the protected thing resolves in a .mjs module");
  assert.ok(chokepoint.ok, "the chokepoint resolves in a .mjs module");
  assert.equal(protectedThing.definition.file, "src/store/secrets.mjs");
  const sites = await adapter.references(protectedThing.definition);
  const classes = sites.map((s) => `${s.file}:${s.line} ${classifySite(s, protectedThing.definition, chokepoint.definition, hint.testFolders)}`);
  assert.deepEqual(classes, [
    "src/__tests__/secrets.test.mjs:1 test",
    "src/__tests__/secrets.test.mjs:2 test",
    "src/api/render.mjs:1 bypass",
    "src/api/render.mjs:5 bypass",
    "src/store/secrets.mjs:8 inside",
  ]);
});

test("with tsgo turned off the same check grades the same through tsserver, and each adapter names the engine that answered", async () => {
  const grades: string[] = [];
  for (const tsgo of [undefined, "0"]) {
    const previous = process.env["COHERENCE_TSGO"];
    if (tsgo === undefined) delete process.env["COHERENCE_TSGO"];
    if (tsgo !== undefined) process.env["COHERENCE_TSGO"] = tsgo;
    const engineAdapter = new TypeScriptAdapter(root);
    try {
      await engineAdapter.ready();
      const broken = await checkChokepoint(engineAdapter, { protects: "SECRET_COLUMNS", chokepoint: "seal", ...hint, root });
      const hidden = await checkChokepoint(engineAdapter, { protects: "HIDDEN", chokepoint: "peek", ...hint, root });
      grades.push(`${engineAdapter.engine}: ${broken.grade} ${JSON.stringify(broken.bypasses)} ${broken.refutation}; ${hidden.grade} ${hidden.refutation}`);
    } finally {
      await engineAdapter.close();
      if (previous === undefined) delete process.env["COHERENCE_TSGO"];
      if (previous !== undefined) process.env["COHERENCE_TSGO"] = previous;
    }
  }
  assert.match(grades[0]!, /^tsgo: /);
  assert.match(grades[1]!, /^tsserver: /);
  assert.equal(grades[0]!.replace(/^tsgo/, "tsserver"), grades[1], grades.join("\n"));
});

test("the default engine grades as tsserver does where TypeScript 7 answers otherwise: a removed baseUrl in a tsconfig, a jsconfig or a referenced config, an augmentation in another file, and a re-export after another statement, a comment or a BOM, and lists a declaration on an import's line", { timeout: 120_000 }, async (t) => {
  budget(t, 15, "d-7914046d");
  const nodeNext = `{ "compilerOptions": { "strict": true, "module": "NodeNext", "moduleResolution": "NodeNext", "noEmit": true }, "include": ["src"] }`;
  const projects = [
    {
      files: { "tsconfig.json": `{ "compilerOptions": { "baseUrl": "src", "moduleResolution": "node", "module": "commonjs", "strict": true, "noEmit": true }, "include": ["src"] }`, "src/lib/secrets.ts": "export const SECRET_COLUMNS = 1;\nexport function seal() { return SECRET_COLUMNS; }\n", "src/leak.ts": 'import { SECRET_COLUMNS } from "lib/secrets";\nexport const leaked = SECRET_COLUMNS;\n' },
      expected: [{ protects: "SECRET_COLUMNS", chokepoint: "seal", graded: 'broken ["src/leak.ts:1","src/leak.ts:2"]' }],
    },
    {
      files: {
        "tsconfig.json": nodeNext,
        "src/a.ts": "export interface Shape { size: number }\nexport function makeShape(): Shape { return { size: 1 }; }\n",
        "src/b.ts": 'import { makeShape } from "./a.js";\ndeclare module "./a.js" {\n  interface Shape { color?: string }\n}\nexport const made = makeShape();\n',
        "src/store/dep.ts": "export const base = 1;\n",
        "src/store/secrets.ts": 'import { base } from "./dep.js"; export const SECRET = { a: base };\nexport function seal() { return SECRET; }\n',
        "src/api/render.ts": 'import { SECRET } from "../store/secrets.js";\nexport const leaked = SECRET;\n',
      },
      expected: [
        { protects: "Shape", chokepoint: "makeShape", graded: "reference-choked []" },
      ],
    },
    {
      files: {
        "tsconfig.json": nodeNext,
        "src/store/s.ts": "export const SECRET = { a: 1 };\nexport const OTHER = 2;\nexport const THIRD = 3;\nexport function seal() { return SECRET; }\n",
        "src/api/barrel.ts": 'export { seal } from "../store/s.js"; export { SECRET } from "../store/s.js";\n',
        "src/api/commented.ts": '/* public */ export { OTHER } from "../store/s.js";\n',
        "src/api/bom.ts": '\uFEFFexport { THIRD } from "../store/s.js";\n',
      },
      expected: [
        { protects: "SECRET", chokepoint: "seal", graded: 'broken ["src/api/barrel.ts:1"]' },
        { protects: "OTHER", chokepoint: "seal", graded: 'broken ["src/api/commented.ts:1"]' },
        { protects: "THIRD", chokepoint: "seal", graded: 'broken ["src/api/bom.ts:1"]' },
      ],
    },
    {
      files: { "jsconfig.json": `{ "compilerOptions": { "allowJs": true, "baseUrl": "src", "module": "commonjs", "moduleResolution": "node", "noEmit": true }, "include": ["src"] }`, "src/store/s.js": "export const SECRET = { a: 1 };\nexport function seal() { return SECRET; }\n", "src/api/leak.js": 'import { SECRET } from "store/s";\nexport const leaked = SECRET;\n' },
      expected: [{ protects: "SECRET", chokepoint: "seal", graded: 'broken ["src/api/leak.js:1","src/api/leak.js:2"]' }],
    },
    {
      files: {
        "tsconfig.json": `{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }`,
        "tsconfig.app.json": `{ "compilerOptions": { "composite": true, "baseUrl": "src", "module": "commonjs", "moduleResolution": "node", "strict": true, "outDir": "out" }, "include": ["src"] }`,
        "src/store/s.ts": "export const SECRET = { a: 1 };\nexport function seal() { return SECRET; }\n",
        "src/api/leak.ts": 'import { SECRET } from "store/s";\nexport const leaked = SECRET;\n',
      },
      expected: [{ protects: "SECRET", chokepoint: "seal", graded: 'broken ["src/api/leak.ts:1","src/api/leak.ts:2"]' }],
    },
  ];
  for (const project of projects) {
    const dir = mkdtempSync(join(tmpdir(), "coherence-tsgo-parity-"));
    for (const [path, text] of Object.entries(project.files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text, "utf8");
    }
    const defaultAdapter = new TypeScriptAdapter(dir);
    try {
      for (const expected of project.expected) {
        const checked = await checkChokepoint(defaultAdapter, { protects: expected.protects, chokepoint: expected.chokepoint, ...hint, root: dir });
        assert.equal(`${checked.grade} ${JSON.stringify(checked.bypasses.map((bypass) => `${bypass.file}:${bypass.line}`))}`, expected.graded, `${expected.protects} through ${defaultAdapter.engine}`);
      }
      if ("src/store/secrets.ts" in project.files) assert.ok((await defaultAdapter.topLevelSymbols("src/store/secrets.ts")).some((symbol) => symbol.name === "SECRET"), `SECRET through ${defaultAdapter.engine}`);
    } finally {
      await defaultAdapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** A TypeScript project written into a fresh temporary folder, by its real path, so the paths tsgo reports are the paths the adapter asks with. */
function tsProject(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coherence-tsgo-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text, "utf8");
  }
  return dir;
}

test("under tsgo a declaration outside the project is dropped before its file is read: the package declaration an augmentation merges with is never parsed", { timeout: 60_000 }, async () => {
  const dir = tsProject({
    "tsconfig.json": `{ "compilerOptions": { "strict": true, "module": "NodeNext", "moduleResolution": "NodeNext", "noEmit": true }, "include": ["src"] }`,
    "node_modules/vendor/package.json": JSON.stringify({ name: "vendor", version: "1.0.0", types: "index.d.ts" }),
    "node_modules/vendor/index.d.ts": "export interface Options { a: string }\n",
    "src/augment.ts": 'import "vendor";\ndeclare module "vendor" {\n  interface Options {\n    secret: string;\n  }\n}\n',
    "src/use.ts": 'import type { Options } from "vendor";\nexport const o: Options = { a: "", secret: "" };\n',
  });
  const tsgoAdapter = new TypeScriptAdapter(dir);
  try {
    await tsgoAdapter.ready();
    assert.equal(tsgoAdapter.engine, "tsgo");
    const sites = await tsgoAdapter.references({ name: "Options", kind: "symbol", file: "src/augment.ts", range: { start: { line: 2, character: 2 }, end: { line: 4, character: 3 } }, selection: { line: 2, character: 12 } });
    assert.deepEqual(sites.map((site) => `${site.file}:${site.line}`), ["src/use.ts:1", "src/use.ts:2"]);
    const read = [...(tsgoAdapter as unknown as { lineCache: Map<string, string[]> }).lineCache.keys()];
    assert.deepEqual(read.filter((file) => file.includes("node_modules")), [], `the adapter read ${read.join(", ")}`);
  } finally {
    await tsgoAdapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("under tsgo a refutation answers from one diagnostic pull: one that draws no refusal comes back unseen without waiting out the window", { timeout: 60_000 }, async () => {
  // SECRET's export shares its line with an import, which visibilityOf reads as not exported, so the refutation asks the compiler to refuse an import it accepts.
  const dir = tsProject({
    "tsconfig.json": `{ "compilerOptions": { "strict": true, "module": "NodeNext", "moduleResolution": "NodeNext", "noEmit": true }, "include": ["src"] }`,
    "src/store/dep.ts": "export const base = 1;\n",
    "src/store/secrets.ts": 'import { base } from "./dep.js"; export const SECRET = { a: base };\nexport function seal() { return SECRET; }\n',
  });
  const tsgoAdapter = new TypeScriptAdapter(dir);
  try {
    await tsgoAdapter.ready();
    assert.equal(tsgoAdapter.engine, "tsgo");
    const resolved = await tsgoAdapter.resolve("SECRET", hint);
    assert.ok(resolved.ok);
    const started = Date.now();
    const refutation = await tsgoAdapter.refute(resolved.definition, undefined);
    const took = Date.now() - started;
    assert.equal(refutation.seen, false, refutation.account);
    assert.match(refutation.account, /drew no diagnostic from the compiler/);
    assert.ok(took < 5_000, `the refutation took ${took} ms; its window is 15 s`);
  } finally {
    await tsgoAdapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grades on JavaScript: broken with a bypass, then a pass once the bypass is gone; the automatic refutation stages .mjs documents the project can see", async () => {
  const broken = await checkChokepoint(adapter, { protects: "SECRET_COLUMNS", chokepoint: "seal", ...hint, root });
  assert.equal(broken.grade, "broken", broken.reason);
  assert.equal(broken.verdict, "fail");
  assert.deepEqual(broken.bypasses, [
    { file: "src/api/render.mjs", line: 1, symbol: "module top level" },
    { file: "src/api/render.mjs", line: 5, symbol: "render.leaked" },
  ]);
  assert.equal(broken.counts.test, 2, "a test reference is reported, never a bypass");
  assert.equal(broken.refutation, "automatic", "both staged sites were seen, so the check is not vacuous on JavaScript");

  write("src/api/render.mjs", RENDER_CLEAN);
  await adapter.forget();
  const clean = await checkChokepoint(adapter, { protects: "SECRET_COLUMNS", chokepoint: "seal", ...hint, root });
  assert.equal(clean.verdict, "pass", clean.reason);
  assert.equal(clean.refutation, "automatic");
  assert.match(clean.reason, /2 test references/);

  // A thing its module does not export. The project has `checkJs` off, so the compiler would check no JavaScript
  // document; the refutation's probe asks for the check itself (`// @ts-check`), and the compiler refuses the import
  // as an ES module's link would. Without that the check waited out its whole window for a diagnostic that never came.
  const started = Date.now();
  const hidden = await checkChokepoint(adapter, { protects: "HIDDEN", chokepoint: "peek", ...hint, root });
  const took = Date.now() - started;
  assert.equal(hidden.grade, "visibility-choked", hidden.reason);
  assert.equal(hidden.verdict, "pass", hidden.reason);
  assert.equal(hidden.refutation, "refused by the language", hidden.refutationAccount);
  assert.match(hidden.refutationAccount ?? "", /coherence-refutation-[0-9a-f]+\.mjs importing HIDDEN was refused by the compiler/, "the account names the .mjs probe the compiler refused");
  assert.ok(took < 5_000, `the refusal arrives as it does for TypeScript, never after the whole wait: ${took} ms`);
});

test("a TypeScript project that tracks its compiled output: the seed, the resolution and the cold-start text search stay on the TypeScript source", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "coherence-tracked-dist-"));
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text, "utf8");
  };
  // `dist/` sorts before `src/` in the walk; `include` names only src. Both copies declare `widget`.
  put("tsconfig.json", `{ "compilerOptions": { "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "strict": true, "noEmit": true }, "include": ["src"] }`);
  put("dist/foo.js", "export const widget = 1;\n");
  put("dist/bar.js", 'import { widget } from "./foo.js";\nexport const bar = widget;\n');
  put("src/foo.ts", "export const widget: number = 1;\n");
  put("src/bar.ts", 'import { widget } from "./foo.js";\nexport const bar: number = widget;\n');
  const fresh = new TypeScriptAdapter(dir);
  try {
    const bare = (await fresh.resolve("widget", hint)) as { ok: boolean; definition?: import("../adapters/adapter.ts").Definition; reason?: string };
    assert.equal(bare.ok, true, bare.reason);
    assert.equal(bare.definition!.file, "src/foo.ts", "the bare name resolves to the source, not the compiled copy the walk lists first");
    const sites = await fresh.references(bare.definition!);
    assert.ok(sites.every((s) => s.file.startsWith("src/")), `every reference is in src/: ${sites.map((s) => s.file).join(", ")}`);
    assert.ok(sites.some((s) => s.file === "src/bar.ts"), "the .js specifier in bar.ts reaches foo.ts");
  } finally {
    await fresh.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
