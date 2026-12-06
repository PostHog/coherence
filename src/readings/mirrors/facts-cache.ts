import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { mirrorsRuleFiles } from "../../plugins/languages.ts";
import { storeVersion, writeKept } from "../../records/index.ts";
import type { FileMirrorFacts } from "./plugin-types.ts";
import { MIRRORS_DIR } from "./recorded.ts";

const FACTS_SHAPE = "mirror-facts-2";
const SAVES_AN_UNREAD_ENTRY_SURVIVES = 4;

interface KeptFacts {
  file: string;
  blob: string;
  isTest: boolean;
  savedAt: number;
  facts: FileMirrorFacts;
}

interface KeptStore {
  saves: number;
  entries: Map<string, KeptFacts>;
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

function isKeptFacts(entry: unknown): entry is KeptFacts {
  if (typeof entry !== "object" || entry === null) return false;
  const candidate = entry as Partial<KeptFacts>;
  return typeof candidate.file === "string" && typeof candidate.blob === "string" && typeof candidate.isTest === "boolean" && typeof candidate.savedAt === "number" && typeof candidate.facts === "object" && candidate.facts !== null;
}

const keyOf = (file: string, blob: string, isTest: boolean): string => `${file}\0${blob}\0${isTest}`;

function readStore(path: string, version: string): KeptStore {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; saves?: unknown; entries?: unknown };
    if (parsed.version !== version || typeof parsed.saves !== "number" || !Array.isArray(parsed.entries)) return { saves: 0, entries: new Map() };
    const entries = parsed.entries.filter(isKeptFacts);
    return { saves: parsed.saves, entries: new Map(entries.map((entry) => [keyOf(entry.file, entry.blob, entry.isTest), entry])) };
  } catch {
    return { saves: 0, entries: new Map() };
  }
}

export function factsCache(root: string): FactsCache {
  const path = join(root, MIRRORS_DIR, "facts.json");
  const version = `${storeVersion(root, FACTS_SHAPE, mirrorsRuleFiles(root))}+typescript@${compilerVersion()}`;
  const kept = readStore(path, version);
  const used = new Map<string, Omit<KeptFacts, "savedAt">>();
  let hasNewFacts = false;
  return {
    factsOf(file, blob, isTest) {
      const entry = kept.entries.get(keyOf(file, blob, isTest));
      if (entry === undefined) return undefined;
      used.set(keyOf(file, blob, isTest), entry);
      return entry.facts;
    },
    keep(file, blob, isTest, facts) {
      used.set(keyOf(file, blob, isTest), { file, blob, isTest, facts });
      hasNewFacts = true;
    },
    save() {
      if (!hasNewFacts && [...used.keys()].every((key) => kept.entries.get(key)?.savedAt === kept.saves)) return;
      const onDisk = readStore(path, version);
      const saves = Math.max(kept.saves, onDisk.saves) + 1;
      const entries = new Map([...kept.entries, ...onDisk.entries]);
      for (const [key, entry] of used) entries.set(key, { ...entry, savedAt: saves });
      writeKept(path, { version, saves, entries: [...entries.values()].filter((entry) => saves - entry.savedAt < SAVES_AN_UNREAD_ENTRY_SURVIVES) });
    },
  };
}
