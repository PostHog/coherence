import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { writeAtomically } from "../../core/index.ts";
import { mirrorsRuleFiles } from "../../plugins/languages.ts";
import { storeVersion } from "../../records/index.ts";
import { sharedDir, sweep, touch } from "./kept-log.ts";
import type { FileMirrorFacts } from "./plugin-types.ts";
import { MIRRORS_DIR } from "./recorded.ts";

const FACTS_SHAPE = "mirror-facts-4";
const FACTS = "facts";
const MAX_FACTS_SEGMENTS = 8;

interface KeptFacts {
  segment: string;
  facts: FileMirrorFacts;
}

export interface FactsKey {
  file: string;
  blob: string;
  isTest: boolean;
}

export interface FactsCache {
  factsOf(file: string, blob: string, isTest: boolean): FileMirrorFacts | undefined;
  keep(file: string, blob: string, isTest: boolean, facts: FileMirrorFacts): void;
  save(): void;
}

function compilerVersion(): string {
  try {
    return String((JSON.parse(readFileSync(createRequire(import.meta.url).resolve("typescript/package.json"), "utf8")) as { version?: unknown }).version);
  } catch {
    return "absent";
  }
}

const keyOf = (file: string, blob: string, isTest: boolean): string => JSON.stringify([file, blob, isTest]);
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

function modifiedAt(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function segmentsNewestFirst(dir: string, prefix: string): string[] {
  try {
    return readdirSync(dir)
      .filter((file) => file.startsWith(prefix) && file.endsWith(".jsonl"))
      .map((file) => ({ file, at: modifiedAt(join(dir, file)) }))
      .sort((left, right) => right.at - left.at)
      .map(({ file }) => file);
  } catch {
    return [];
  }
}

function segmentLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n");
  } catch {
    return [];
  }
}

function parsedFacts(line: string): FileMirrorFacts | undefined {
  try {
    const facts = JSON.parse(line.slice(line.indexOf("\t") + 1)) as unknown;
    return typeof facts === "object" && facts !== null ? (facts as FileMirrorFacts) : undefined;
  } catch {
    return undefined;
  }
}

function factsWanted(dir: string, segments: readonly string[], wanted: ReadonlySet<string>): Map<string, KeptFacts> {
  const found = new Map<string, KeptFacts>();
  for (const segment of segments) {
    if (found.size === wanted.size) break;
    for (const line of segmentLines(join(dir, segment))) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const key = line.slice(0, tab);
      if (!wanted.has(key) || found.has(key)) continue;
      const facts = parsedFacts(line);
      if (facts !== undefined) found.set(key, { segment, facts });
      if (found.size === wanted.size) break;
    }
  }
  return found;
}

function linesOutside(dir: string, segments: readonly string[], keys: ReadonlySet<string>): string[] {
  const lineByKey = new Map<string, string>();
  for (const segment of segments) {
    for (const line of segmentLines(join(dir, segment))) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const key = line.slice(0, tab);
      if (!keys.has(key) && !lineByKey.has(key)) lineByKey.set(key, line);
    }
  }
  return [...lineByKey.values()];
}

function writeSegment(dir: string, prefix: string, lines: readonly string[]): string | undefined {
  const content = `${lines.join("\n")}\n`;
  const file = `${prefix}${hashOf(content)}.jsonl`;
  try {
    writeAtomically(join(dir, file), content);
    return file;
  } catch {
    return undefined;
  }
}

function removeOldFactsFile(root: string): void {
  try {
    rmSync(join(root, MIRRORS_DIR, "facts.json"), { force: true });
  } catch {
    return;
  }
}

export function factsCache(root: string, wanted: readonly FactsKey[]): FactsCache {
  const dir = sharedDir(root);
  const version = `${storeVersion(root, FACTS_SHAPE, mirrorsRuleFiles(root))}+typescript@${compilerVersion()}`;
  const prefix = `${FACTS}.${hashOf(version)}.`;
  const segments = dir === undefined ? [] : segmentsNewestFirst(dir, prefix);
  const kept = dir === undefined ? new Map<string, KeptFacts>() : factsWanted(dir, segments, new Set(wanted.map(({ file, blob, isTest }) => keyOf(file, blob, isTest))));
  const used = new Map<string, KeptFacts>();
  const fresh = new Map<string, string>();
  return {
    factsOf(file, blob, isTest) {
      const key = keyOf(file, blob, isTest);
      const entry = kept.get(key);
      if (entry !== undefined) used.set(key, entry);
      return entry?.facts;
    },
    keep(file, blob, isTest, facts) {
      const key = keyOf(file, blob, isTest);
      used.delete(key);
      fresh.set(key, `${key}\t${JSON.stringify(facts)}`);
    },
    save() {
      removeOldFactsFile(root);
      if (dir === undefined) return;
      const supplying = new Set([...used.values()].map((entry) => entry.segment));
      const now = new Date();
      for (const segment of supplying) touch(join(dir, segment), now);
      sweep(dir, FACTS, now.getTime());
      if (supplying.size + (fresh.size > 0 ? 1 : 0) <= MAX_FACTS_SEGMENTS) {
        if (fresh.size > 0) writeSegment(dir, prefix, [...fresh.values()]);
        return;
      }
      const merged = writeSegment(dir, prefix, [...fresh.values(), ...[...used].map(([key, entry]) => `${key}\t${JSON.stringify(entry.facts)}`)]);
      if (merged === undefined) return;
      const mergedKeys = new Set([...fresh.keys(), ...used.keys()]);
      const replaced = [...supplying].filter((segment) => segment !== merged);
      const leftover = linesOutside(dir, replaced, mergedKeys);
      if (leftover.length > 0 && writeSegment(dir, prefix, leftover) === undefined) return;
      for (const segment of replaced) rmSync(join(dir, segment), { force: true });
    },
  };
}
