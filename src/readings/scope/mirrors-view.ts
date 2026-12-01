/**
 * The Mirrors view: duplicated definitions, repeated API patterns, active
 * import migrations, drifted file lists, and tuning proposals from the mirror
 * reading. Empty classes are omitted so the page leads with active findings.
 *
 * Pure function from `ShellState` to markup, bundled for the browser with zero
 * Node imports.
 */

import { componentId, componentOfFile, plural, stamp, textMatches } from "./derive.ts";
import { html, slug, type Markup } from "./html.ts";
import type { MirrorsSection, ShellState, SpecComponent } from "./model.ts";
import type { TuningProposal } from "../mirrors/advice.ts";
import type { EffectMotif, Finding, MigrationArrow, Restatement, RestatementKind } from "../mirrors/model.ts";
import type { ScopeMirrorsReading } from "../mirrors/recorded.ts";

const MIRRORS_LEAD =
  "As a project develops, the same lists, rules, and ways of doing work tend to proliferate across files and components. That makes change harder and invites silent drift, where one copy moves forward while the others fall behind. Each entry here is advisory — use it to decide what belongs in one shared home, what a type or test should hold together, and what differs on purpose.";

const KIND_LABEL: Record<RestatementKind, string> = {
  drift: "drifted list",
  subset: "subset",
  rule: "rule",
  parser: "parser",
  constant: "constant",
  copy: "copy",
};

interface MigrationGroup {
  toModule: string;
  scope: string;
  language: "ts" | "py";
  arrows: MigrationArrow[];
  maxFiles: number;
  commits: string[];
  minDirectionality: number;
  targetFile: string | undefined;
}

function splitImport(spec: string): { mod: string; sym: string } {
  const idx = spec.lastIndexOf("::");
  return idx < 0 ? { mod: spec, sym: "" } : { mod: spec.slice(0, idx), sym: spec.slice(idx + 2) };
}

function shortPrim(prim: string): string {
  const idx = prim.lastIndexOf("::");
  if (idx >= 0) return prim.slice(idx + 2);
  const colon = prim.lastIndexOf(":");
  return colon >= 0 ? prim.slice(colon + 1) : prim;
}

function isDrifted(r: Restatement): boolean {
  return r.kind === "drift" || (r.kind === "subset" && r.odd !== undefined);
}

function isLowPriority(r: Restatement): boolean {
  return r.idiom === true || r.buildConfig === true;
}

function restatementHeadline(r: Restatement): string {
  const names = [...new Set(r.sites.map((s) => s.name).filter((n): n is string => n !== undefined && n !== ""))];
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} / ${names[1]}`;
  if (names.length > 2) return `${names[0]}, ${names[1]} (+${names.length - 2})`;
  if (r.members !== undefined && r.members.length > 0) {
    const head = r.members.slice(0, 4).join(", ");
    return r.members.length > 4 ? `${head}, …` : head;
  }
  return r.value.length > 64 ? `${r.value.slice(0, 63)}…` : r.value;
}

function motifHeadline(motif: EffectMotif): string {
  return motif.primitives.map(shortPrim).join(" + ");
}

function groupMigrations(arrows: readonly MigrationArrow[]): MigrationGroup[] {
  const byKey = new Map<string, MigrationGroup>();
  for (const arrow of arrows) {
    const { mod: toModule } = splitImport(arrow.to);
    const key = `${arrow.language}\u0000${arrow.scope}\u0000${toModule}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        toModule,
        scope: arrow.scope,
        language: arrow.language,
        arrows: [arrow],
        maxFiles: arrow.files,
        commits: [...arrow.commits],
        minDirectionality: arrow.directionality,
        targetFile: arrow.targetFile,
      });
    } else {
      existing.arrows.push(arrow);
      existing.maxFiles = Math.max(existing.maxFiles, arrow.files);
      for (const sha of arrow.commits) if (!existing.commits.includes(sha)) existing.commits.push(sha);
      existing.minDirectionality = Math.min(existing.minDirectionality, arrow.directionality);
      existing.targetFile ??= arrow.targetFile;
    }
  }
  return [...byKey.values()].sort((a, b) => b.maxFiles - a.maxFiles || b.arrows.length - a.arrows.length || a.toModule.localeCompare(b.toModule));
}

/** Merge pairwise excluded copies that share the exact same member list and exclusion rule into one card. */
function dedupeApart(items: readonly Restatement[]): Restatement[] {
  const out: Restatement[] = [];
  const byKey = new Map<string, Restatement>();
  for (const r of items) {
    const key =
      r.kind === "copy" && r.members !== undefined
        ? `${r.by?.key ?? ""}\u0000${r.by?.entry ?? ""}\u0000${r.test ?? ""}\u0000${[...r.members].sort().join("\u0000")}`
        : undefined;
    const into = key === undefined ? undefined : byKey.get(key);
    if (into === undefined) {
      const copy: Restatement = { ...r, sites: [...r.sites] };
      out.push(copy);
      if (key !== undefined) byKey.set(key, copy);
    } else {
      const seen = new Set(into.sites.map((s) => `${s.file}:${s.line}`));
      for (const s of r.sites) {
        if (!seen.has(`${s.file}:${s.line}`)) {
          into.sites.push(s);
          seen.add(`${s.file}:${s.line}`);
        }
      }
    }
  }
  return out;
}

export function mirrorArrowId(group: Pick<MigrationGroup, "toModule" | "scope">, index: number): string {
  const tail = group.toModule.split("/").pop() ?? group.toModule;
  return `mirror-migration-${index + 1}-${slug(tail) || "import"}`;
}

export function mirrorRestatementId(restatement: Restatement, index: number): string {
  return `mirror-restatement-${index + 1}-${slug(restatement.kind)}`;
}

export function mirrorMotifId(motif: EffectMotif, index: number): string {
  return `mirror-motif-${index + 1}-${slug(shortPrim(motif.primitives[0] ?? "pattern")) || "pattern"}`;
}

function mirrorAlarmId(finding: Finding, index: number): string {
  return `mirror-alarm-${index + 1}-${slug(finding.a.name) || "alarm"}`;
}

function ms(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${value} ms`;
}

function viewOf(state: ShellState): { query: string; section: MirrorsSection } {
  return state.mirrorsView ?? { query: "", section: "" };
}

function unreadSummary(unread: Record<string, number>): string | null {
  const entries = Object.entries(unread)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return null;
  return `${entries.map(([ext, n]) => `${n} ${ext}`).join(", ")} skipped (not parsed)`;
}

function arrowMatches(arrow: MigrationArrow, query: string): boolean {
  return textMatches(
    query,
    arrow.from,
    arrow.to,
    arrow.language === "ts" ? "typescript ts" : "python py",
    arrow.scope || "root",
    arrow.targetFile,
    arrow.commits,
  );
}

function restatementMatches(r: Restatement, query: string): boolean {
  return textMatches(
    query,
    r.kind,
    KIND_LABEL[r.kind],
    r.value,
    r.members,
    r.source,
    r.odd?.member,
    r.odd?.lacks,
    r.test,
    r.declared,
    r.by?.key,
    r.by?.entry,
    r.sites.map((s) => `${s.file}:${s.line} ${s.name ?? ""}`),
  );
}

function motifMatches(m: EffectMotif, query: string): boolean {
  return textMatches(
    query,
    m.primitives,
    m.primitives.map(shortPrim),
    m.wrappers.map((w) => `${w.name} ${w.file}`),
    m.sites.map((s) => `${s.file}:${s.line} ${s.fn}`),
  );
}

function alarmMatches(f: Finding, query: string): boolean {
  return textMatches(query, f.a.name, f.a.file, f.b.name, f.b.file, f.verdict, f.onlyA, f.onlyB);
}

function renderComponentTag(file: string, components: readonly SpecComponent[]): Markup | null {
  const component = componentOfFile(file, components);
  if (component === undefined || component.folder === ".") return null;
  return html` <a class="related-link mirror-component" href="#${componentId(component.folder)}">${component.name}</a>`;
}

function renderValuePreview(restatement: Restatement): Markup {
  if (restatement.members !== undefined && restatement.members.length > 0) {
    const shown = restatement.members.slice(0, 14);
    const extra = restatement.members.length - shown.length;
    return html`<p class="definition mirror-members">${shown.map(
      (m) => html`<code class="mirror-chip">${m}</code>`,
    )}${extra > 0 ? html`<span class="quiet"> +${extra} more</span>` : null}</p>`;
  }
  const text = restatement.value.length > 180 ? `${restatement.value.slice(0, 179)}…` : restatement.value;
  return html`<p class="definition mirror-value"><code>${text}</code></p>`;
}

function uniqueRawMotifFiles(motifs: readonly EffectMotif[]): number {
  const files = new Set<string>();
  for (const m of motifs) {
    const wrapperFiles = new Set(m.wrappers.map((w) => w.file));
    for (const s of m.sites) if (!wrapperFiles.has(s.file)) files.add(s.file);
  }
  return files.size;
}

function driftedCountOf(reading: ScopeMirrorsReading): number {
  return reading.counts.drifted ?? reading.restatements.filter(isDrifted).length;
}

function renderSummary(reading: ScopeMirrorsReading, tuning: readonly TuningProposal[]): Markup | null {
  const { counts } = reading;
  const driftedCount = driftedCountOf(reading);
  const totalMotifs = reading.motifs.length + (reading.omittedMotifs ?? 0);
  const withWrappers = reading.motifs.filter((m) => m.wrappers.length > 0).length;
  const rawFiles = reading.rawMotifFiles ?? uniqueRawMotifFiles(reading.motifs);
  const groupedMigrations = groupMigrations(reading.migrations);
  const tsArrows = reading.migrations.filter((a) => a.language === "ts").length;
  const pyArrows = reading.migrations.filter((a) => a.language === "py").length;
  const langParts = [pyArrows > 0 ? `${pyArrows} Python` : null, tsArrows > 0 ? `${tsArrows} TypeScript` : null].filter((p): p is string => p !== null);

  const dupSub = [
    driftedCount > 0 ? `${driftedCount} drifted` : null,
    counts.held > 0 ? `${counts.held} already held by code` : null,
    counts.testNamed > 0 ? `${counts.testNamed} named in tests` : null,
    counts.excluded > 0 ? `${counts.excluded} excluded` : null,
    counts.declared > 0 ? `${counts.declared} marked intentional` : null,
  ].filter((p): p is string => p !== null);

  const tiles: Markup[] = [];
  if (counts.unheld > 0) {
    tiles.push(html`<div class="mirror-stat" data-stat="restatements">
      <p class="mirror-stat-label">Duplicated definitions</p>
      <p class="mirror-stat-value">${counts.unheld}</p>
      <p class="mirror-stat-sub quiet">${dupSub.length > 0 ? dupSub.join(" · ") : "values, lists, rules, and parsers"}</p>
    </div>`);
  }
  if (totalMotifs > 0) {
    tiles.push(html`<div class="mirror-stat" data-stat="motifs">
      <p class="mirror-stat-label">Repeated API patterns</p>
      <p class="mirror-stat-value">${totalMotifs}</p>
      <p class="mirror-stat-sub quiet">${withWrappers > 0 ? `${plural(withWrappers, "has a shared helper", "have shared helpers")} · ` : ""}${plural(rawFiles, "file to review", "files to review")}</p>
    </div>`);
  }
  if (reading.migrations.length > 0) {
    tiles.push(html`<div class="mirror-stat" data-stat="migrations">
      <p class="mirror-stat-label">Import migrations</p>
      <p class="mirror-stat-value">${groupedMigrations.length}</p>
      <p class="mirror-stat-sub quiet">${plural(reading.migrations.length, "symbol", "symbols")}${langParts.length > 0 ? ` (${langParts.join(", ")})` : ""}</p>
    </div>`);
  }
  if (reading.alarms.length > 0) {
    tiles.push(html`<div class="mirror-stat" data-stat="alarms">
      <p class="mirror-stat-label">Drifted file lists</p>
      <p class="mirror-stat-value">${reading.alarms.length}</p>
      <p class="mirror-stat-sub quiet">hand-kept lists behind their import closure</p>
    </div>`);
  }
  if (tuning.length > 0) {
    tiles.push(html`<div class="mirror-stat" data-stat="tuning">
      <p class="mirror-stat-label">Tuning proposals</p>
      <p class="mirror-stat-value">${tuning.length}</p>
      <p class="mirror-stat-sub quiet">from repeated declined hook advice</p>
    </div>`);
  }

  if (tiles.length === 0) return null;
  return html`<div class="mirrors-summary" data-field="mirrors-summary">${tiles}</div>`;
}

function renderHowTo(): Markup {
  return html`<details class="record mirror-how-to" data-field="mirrors-how-to">
    <summary>How to act on an entry (consolidate, mark intentional, or silence)</summary>
    <ul class="mirror-howto-list">
      <li><strong>Share one home:</strong> export the list, constant, or helper from one module and import it, or type a subset against the parent list so the compiler holds them together.</li>
      <li><strong>Mark an intentional difference:</strong> add <code>// differs on purpose from &lt;file&gt;: &lt;reason&gt;</code> on the line above a diverged copy so it moves to <em>Tracked separately</em>.</li>
      <li><strong>Silence deliberate patterns or standalone scripts:</strong> add file globs or regexes under <code>"restatements"</code> (<code>data</code>, <code>scripts</code>, <code>values</code>) in <code>coherence.config.json</code>.</li>
    </ul>
  </details>`;
}

function renderAlarms(alarms: readonly Finding[], query: string): Markup | null {
  if (alarms.length === 0) return null;
  const shown = alarms.filter((f) => alarmMatches(f, query));
  if (query !== "" && shown.length === 0) return null;
  return html`<section class="mirrors-section mirrors-alarms" data-field="mirrors-alarms" aria-labelledby="mirrors-alarms-heading">
    <h3 class="mirrors-subhead" id="mirrors-alarms-heading">Drifted file lists (${shown.length})</h3>
    <p class="quiet mirrors-sublead">Hand-kept lists of files that fell behind the files actually imported.</p>
    ${shown.map((f, i) => {
      const id = mirrorAlarmId(f, i);
      return html`<article class="entry mirror-card mirror-alarm" id="${id}" data-verdict="${f.verdict}">
        <div class="margin">
          <h4 class="headword"><a href="#${id}">${f.a.name}</a></h4>
          <p class="status"><span class="mirror-badge" data-tone="warn">${f.verdict}</span></p>
          <p class="defined-by"><code>${f.a.file}${f.a.line > 0 ? `:${f.a.line}` : ""}</code></p>
        </div>
        <div class="body">
          <p class="definition">Mirrors <code>${f.b.name}</code> (${f.b.file}${f.b.line > 0 ? `:${f.b.line}` : ""}).</p>
          ${f.onlyA.length > 0 ? html`<p class="mirror-detail"><span class="label">only in ${f.a.name}</span> ${f.onlyA.map((m) => html`<code class="mirror-chip">${m}</code>`)}</p>` : null}
          ${f.onlyB.length > 0 ? html`<p class="mirror-detail"><span class="label">missing from ${f.a.name}</span> ${f.onlyB.map((m) => html`<code class="mirror-chip">${m}</code>`)}</p>` : null}
        </div>
      </article>`;
    })}
  </section>`;
}

function renderTuning(tuning: readonly TuningProposal[], query: string): Markup | null {
  if (tuning.length === 0) return null;
  const shown = tuning.filter((p) => textMatches(query, p.key, p.entry, p.why));
  if (shown.length === 0) return null;
  return html`<section class="mirrors-section mirrors-tuning" data-field="mirrors-tuning" aria-labelledby="mirrors-tuning-heading">
    <h3 class="mirrors-subhead" id="mirrors-tuning-heading">Tuning proposals (${shown.length})</h3>
    <p class="quiet mirrors-sublead">Proposed from repeated declined hook advice. Never written automatically; copy into <code>coherence.config.json</code> if deliberate.</p>
    <ul class="mirror-tuning-list">${shown.map(
      (p) => html`<li><span class="mirror-badge">${p.key}</span> <code>${p.entry}</code> <span class="quiet">— ${p.why}</span></li>`,
    )}</ul>
  </section>`;
}

function renderRestatement(r: Restatement, index: number, components: readonly SpecComponent[], bucket?: "testNamed" | "excluded" | "declared" | "unnamed"): Markup {
  const id = bucket === undefined ? mirrorRestatementId(r, index) : `mirror-${bucket}-${index + 1}-${slug(r.kind)}`;
  const drifted = isDrifted(r);
  const headline = restatementHeadline(r);
  const historyBadge = r.standing === 2 ? "edited separately" : r.standing === 3 ? "edited together" : undefined;
  return html`<article class="entry mirror-card mirror-restatement" id="${id}" data-kind="${r.kind}"${r.standing !== undefined ? html` data-standing="${r.standing}"` : null}>
    <div class="margin">
      <h4 class="headword"><a href="#${id}">${headline}</a></h4>
      <p class="status">
        <span class="mirror-badge">${KIND_LABEL[r.kind]}</span>
        ${drifted ? html`<span class="mirror-badge" data-tone="warn">drifted</span>` : null}
        ${historyBadge !== undefined ? html`<span class="mirror-badge">${historyBadge}</span>` : null}
        ${r.crossPackage ? html`<span class="mirror-badge">cross-package</span>` : null}
        ${r.buildConfig ? html`<span class="mirror-badge">build config</span>` : null}
        ${r.idiom ? html`<span class="mirror-badge" title="Generic regex with no project-specific words">generic regex</span>` : null}
      </p>
      <p class="defined-by">${plural(r.sites.length, "site", "sites")}</p>
    </div>
    <div class="body">
      ${renderValuePreview(r)}
      ${r.odd !== undefined ? html`<p class="mirror-odd" data-field="drift-odd"><span class="label">missing</span> <code>${r.odd.member}</code> is absent at <code>${r.odd.lacks}</code></p>` : null}
      <ul class="mirror-sites">${r.sites.map(
        (site) => html`<li><code>${site.file}${site.line > 0 ? `:${site.line}` : ""}</code>${site.name !== undefined ? html` <span class="quiet">as</span> <code>${site.name}</code>` : null}${renderComponentTag(site.file, components)}</li>`,
      )}</ul>
      ${r.test !== undefined ? html`<p class="mirror-detail quiet"><span class="label">named in test</span> <code>${r.test}</code></p>` : null}
      ${r.by !== undefined ? html`<p class="mirror-detail quiet"><span class="label">excluded by</span> <code>${r.by.key}: ${r.by.entry}</code></p>` : null}
      ${r.declared !== undefined ? html`<p class="mirror-detail quiet"><span class="label">intentional</span> ${r.declared}</p>` : null}
      ${bucket === undefined && r.source !== "" ? html`<p class="mirror-source"><span class="label">suggested fix</span> ${r.source}</p>` : null}
    </div>
  </article>`;
}

function renderRestatements(reading: ScopeMirrorsReading, components: readonly SpecComponent[], query: string, onlyDrifted: boolean): Markup | null {
  const pool = onlyDrifted ? reading.restatements.filter(isDrifted) : reading.restatements;
  const driftedTotal = driftedCountOf(reading);
  if (pool.length === 0 && (!onlyDrifted || driftedTotal === 0)) return null;
  const shown = pool.filter((r) => restatementMatches(r, query));
  const primary = query === "" && !onlyDrifted ? shown.filter((r) => !isLowPriority(r)) : shown;
  const lowPriority = query === "" && !onlyDrifted ? shown.filter(isLowPriority) : [];
  const total = onlyDrifted ? driftedTotal : reading.counts.unheld;
  const omittedDrifted = onlyDrifted ? Math.max(0, driftedTotal - pool.length) : 0;
  const heading = onlyDrifted ? "Drifted definitions" : "Duplicated definitions";
  const sublead = onlyDrifted
    ? "Copies that have already diverged — one site has a member another site lacks."
    : "Lists, constants, regexes, and parsers repeated across files with no import, type, or test keeping them in sync.";

  return html`<section class="mirrors-section" data-field="mirrors-restatements" aria-labelledby="mirrors-restatements-heading">
    <h3 class="mirrors-subhead" id="mirrors-restatements-heading">${heading} (${query === "" ? total : `${shown.length} of ${pool.length}`})</h3>
    <p class="quiet mirrors-sublead">${sublead}</p>
    ${shown.length === 0
      ? html`<p class="quiet">No entry matches “${query}”.</p>`
      : primary.map((r, i) => renderRestatement(r, i, components))}
    ${lowPriority.length > 0
      ? html`<details class="record mirrors-low-priority" data-field="mirrors-low-priority">
          <summary>Low-priority generic regexes &amp; build configs (${lowPriority.length})</summary>
          ${lowPriority.map((r, i) => renderRestatement(r, primary.length + i, components))}
        </details>`
      : null}
    ${omittedDrifted > 0
      ? html`<p class="quiet" data-field="omitted-drifted">${plural(omittedDrifted, "more drifted definition is", "more drifted definitions are")} omitted from this page's cap; run <code>coherence query mirrors --restatements</code> to list every one.</p>`
      : null}
    ${!onlyDrifted && reading.omittedRestatements !== undefined && reading.omittedRestatements > 0
      ? html`<p class="quiet" data-field="omitted-restatements">${plural(reading.omittedRestatements, "more duplicated definition is", "more duplicated definitions are")} omitted from this page; run <code>coherence query mirrors --restatements</code> to list every one.</p>`
      : null}
  </section>`;
}

function renderMotif(motif: EffectMotif, index: number, components: readonly SpecComponent[]): Markup {
  const id = mirrorMotifId(motif, index);
  const wrapperKeys = new Set(motif.wrappers.map((w) => `${w.file}\u0000${w.name}`));
  const rawSites = motif.sites.filter((s) => !wrapperKeys.has(`${s.file}\u0000${s.fn}`));
  const headline = motifHeadline(motif);
  return html`<article class="entry mirror-card mirror-motif" id="${id}">
    <div class="margin">
      <h4 class="headword"><a href="#${id}">${headline}</a></h4>
      <p class="status">${plural(motif.rawFiles, "raw file", "raw files")}${motif.files !== motif.rawFiles ? ` of ${motif.files}` : ""}</p>
      ${motif.wrappers.length > 0
        ? html`<p class="defined-by">${plural(motif.wrappers.length, "shared helper", "shared helpers")}</p>`
        : html`<p class="defined-by quiet">no shared helper yet</p>`}
    </div>
    <div class="body">
      <p class="definition mirror-primitives">${motif.primitives.map((p) => html`<code class="mirror-chip">${p}</code>`)}</p>
      ${motif.wrappers.length > 0
        ? html`<p class="mirror-detail"><span class="label">existing helpers</span> ${motif.wrappers.map(
            (w, idx) => html`${idx > 0 ? ", " : ""}<code>${w.name}</code> <span class="quiet">(${w.file} · ${plural(w.callers, "caller", "callers")})</span>${renderComponentTag(w.file, components)}`,
          )}</p>`
        : null}
      ${rawSites.length > 0
        ? html`<details class="record mirror-sites-fold">
            <summary>Raw call sites (${rawSites.length} in ${plural(motif.rawFiles, "file", "files")})</summary>
            <ul class="mirror-sites">${rawSites.map(
              (site) => html`<li><code>${site.file}:${site.line}</code> <code>${site.fn}</code>${site.exported ? html` <span class="mirror-badge">exported</span>` : null}${renderComponentTag(site.file, components)}</li>`,
            )}</ul>
          </details>`
        : null}
    </div>
  </article>`;
}

function renderMotifs(reading: ScopeMirrorsReading, components: readonly SpecComponent[], query: string): Markup | null {
  if (reading.motifs.length === 0) return null;
  const shown = reading.motifs.filter((m) => motifMatches(m, query));
  const total = reading.motifs.length + (reading.omittedMotifs ?? 0);
  return html`<section class="mirrors-section" data-field="mirrors-motifs" aria-labelledby="mirrors-motifs-heading">
    <h3 class="mirrors-subhead" id="mirrors-motifs-heading">Repeated API patterns (${query === "" ? total : `${shown.length} of ${reading.motifs.length}`})</h3>
    <p class="quiet mirrors-sublead">External, I/O, or lifecycle calls repeated together across production files, highlighting shared helpers where callers can consolidate.</p>
    ${shown.length === 0
      ? html`<p class="quiet">No repeated API pattern matches “${query}”.</p>`
      : shown.map((m, i) => renderMotif(m, i, components))}
    ${reading.omittedMotifs !== undefined && reading.omittedMotifs > 0
      ? html`<p class="quiet" data-field="omitted-motifs">${plural(reading.omittedMotifs, "more pattern is", "more patterns are")} omitted from this page; run <code>coherence query mirrors --paradigms</code> to list every one.</p>`
      : null}
  </section>`;
}

function renderMigrationGroup(group: MigrationGroup, index: number): Markup {
  const id = mirrorArrowId(group, index);
  const langLabel = group.language === "ts" ? "TypeScript" : "Python";
  const pct = Math.round(group.minDirectionality * 100);
  const fromModules = [...new Set(group.arrows.map((a) => splitImport(a.from).mod))];
  const headline = fromModules.length === 1 ? `${fromModules[0]} → ${group.toModule}` : `→ ${group.toModule}`;
  return html`<article class="entry mirror-card mirror-arrow" id="${id}" data-language="${group.language}">
    <div class="margin">
      <h4 class="headword"><a href="#${id}">${headline}</a></h4>
      <p class="status">
        <span class="mirror-badge" data-lang="${group.language}">${langLabel}</span>
        <span class="mirror-badge">scope: ${group.scope === "" ? "root" : group.scope}</span>
      </p>
      <p class="defined-by">up to ${plural(group.maxFiles, "file", "files")} · ${plural(group.commits.length, "commit", "commits")}</p>
      <p class="defined-by">${pct === 100 ? "all forward" : `${pct}% forward`}</p>
    </div>
    <div class="body">
      <ul class="mirror-migration-list">${group.arrows.map((arrow) => html`<li>
        <code class="mirror-from">${arrow.from}</code>
        <span class="mirror-arrow-glyph" aria-hidden="true">→</span>
        <code class="mirror-to">${arrow.to}</code>
        <span class="quiet">(${plural(arrow.files, "file", "files")})</span>
      </li>`)}</ul>
      ${group.targetFile !== undefined ? html`<p class="mirror-detail quiet"><span class="label">target file</span> <code>${group.targetFile}</code></p>` : null}
      <p class="mirror-detail quiet"><span class="label">commits</span> ${group.commits.slice(0, 8).map((sha, idx) => html`${idx > 0 ? " " : ""}<code>${sha}</code>`)}${group.commits.length > 8 ? html` +${group.commits.length - 8} more` : null}</p>
    </div>
  </article>`;
}

function renderMigrations(reading: ScopeMirrorsReading, query: string): Markup | null {
  if (reading.migrations.length === 0 && reading.migrationsNote === undefined) return null;
  const matched = reading.migrations.filter((a) => arrowMatches(a, query));
  const groups = groupMigrations(matched);
  const totalGroups = groupMigrations(reading.migrations).length;
  return html`<section class="mirrors-section" data-field="mirrors-migrations" aria-labelledby="mirrors-migrations-heading">
    <h3 class="mirrors-subhead" id="mirrors-migrations-heading">Import migrations (${query === "" ? totalGroups : `${groups.length} of ${totalGroups}`})</h3>
    <p class="quiet mirrors-sublead">Directional import replacements mined from git history. Adding a new import of the old path inside its scope triggers an advisory hook.</p>
    ${reading.migrationsNote !== undefined ? html`<p class="mirror-note" data-field="migrations-note">${reading.migrationsNote}</p>` : null}
    ${reading.migrations.length === 0
      ? null
      : groups.length === 0
        ? html`<p class="quiet">No import migration matches “${query}”.</p>`
        : groups.map((group, i) => renderMigrationGroup(group, i))}
  </section>`;
}

function renderApartBucket(
  title: string,
  items: readonly Restatement[],
  omitted: number | undefined,
  components: readonly SpecComponent[],
  bucket: "testNamed" | "excluded" | "declared" | "unnamed",
): Markup | null {
  if (items.length === 0 && (omitted ?? 0) === 0) return null;
  return html`<div class="mirrors-apart-group" data-bucket="${bucket}">
    <h4 class="mirrors-bucket-head">${title} (${items.length + (omitted ?? 0)})</h4>
    ${items.map((r, i) => renderRestatement(r, i, components, bucket))}
    ${omitted !== undefined && omitted > 0 ? html`<p class="quiet">and ${omitted} more in this group.</p>` : null}
  </div>`;
}

function renderApart(reading: ScopeMirrorsReading, components: readonly SpecComponent[], query: string, forceOpen: boolean): Markup | null {
  const testNamed = dedupeApart(reading.testNamed).filter((r) => restatementMatches(r, query));
  const excluded = dedupeApart(reading.excluded).filter((r) => restatementMatches(r, query));
  const declared = dedupeApart(reading.declared).filter((r) => restatementMatches(r, query));
  const unnamed = (reading.unnamed ?? []).filter((r) => restatementMatches(r, query));
  const totalApart = reading.counts.testNamed + reading.counts.excluded + reading.counts.declared + reading.counts.unnamed;
  if (totalApart === 0 && reading.counts.held === 0) return null;
  const matched = testNamed.length + excluded.length + declared.length + unnamed.length;
  if (query !== "" && matched === 0 && !forceOpen) return null;
  const open = forceOpen || query !== "";

  const parts = [
    reading.counts.held > 0 ? `${reading.counts.held} held by code` : null,
    reading.counts.testNamed > 0 ? `${reading.counts.testNamed} named in tests` : null,
    reading.counts.excluded > 0 ? `${reading.counts.excluded} excluded` : null,
    reading.counts.declared > 0 ? `${reading.counts.declared} intentional` : null,
    reading.counts.unnamed > 0 ? `${reading.counts.unnamed} unnamed literals` : null,
  ].filter((p): p is string => p !== null);

  return html`<section class="mirrors-section" data-field="mirrors-apart" aria-labelledby="mirrors-apart-heading">
    <details class="record mirrors-apart" ${open ? "open" : ""}>
      <summary id="mirrors-apart-heading">Tracked separately (${totalApart + reading.counts.held}): ${parts.join(" · ")}</summary>
      <p class="quiet mirrors-sublead">Kept out of the main list because code already links them, a test names them, config excludes them, or a comment marks them intentional.</p>
      ${reading.counts.held > 0 && query === ""
        ? html`<p class="quiet" data-field="mirrors-held">${plural(reading.counts.held, "copy is", "copies are")} already held equal by an import, shared type, or declared mirror.</p>`
        : null}
      ${renderApartBucket("Named in a test", testNamed, query === "" ? reading.omittedTestNamed : undefined, components, "testNamed")}
      ${renderApartBucket("Excluded by config or external ownership", excluded, query === "" ? reading.omittedExcluded : undefined, components, "excluded")}
      ${renderApartBucket("Marked intentional", declared, query === "" ? reading.omittedDeclared : undefined, components, "declared")}
      ${unnamed.length > 0
        ? renderApartBucket("Bare unnamed literals", unnamed, query === "" ? reading.omittedUnnamed : undefined, components, "unnamed")
        : reading.counts.unnamed > 0 && query === ""
          ? html`<p class="quiet" data-field="mirrors-unnamed">${plural(reading.counts.unnamed, "bare unnamed literal is", "bare unnamed literals are")} repeated across files and tracked apart from named constants.</p>`
          : null}
    </details>
  </section>`;
}

function availableSections(state: ShellState): { value: MirrorsSection; label: string }[] {
  const options: { value: MirrorsSection; label: string }[] = [{ value: "", label: "all sections" }];
  if (state.mirrors?.kind !== "present") return options;
  const r = state.mirrors.reading;
  if (driftedCountOf(r) > 0) options.push({ value: "drifted", label: "drifted only" });
  if (r.restatements.length > 0) options.push({ value: "restatements", label: "duplicated definitions" });
  if (r.motifs.length > 0) options.push({ value: "motifs", label: "repeated API patterns" });
  if (r.migrations.length > 0 || r.migrationsNote !== undefined) options.push({ value: "migrations", label: "import migrations" });
  if (r.counts.held + r.counts.testNamed + r.counts.excluded + r.counts.declared + r.counts.unnamed > 0) {
    options.push({ value: "apart", label: "tracked separately" });
  }
  return options;
}

export function renderMirrorsTools(state: ShellState): Markup {
  const view = viewOf(state);
  const sections = availableSections(state);
  return html`<div class="view-tools">
    <label class="search">
      <span class="label">Search</span>
      <input type="search" data-search value="${view.query}" placeholder="symbol, file, value, API call, or helper" autocomplete="off" spellcheck="false">
    </label>
    ${sections.length > 1
      ? html`<div class="filters">
          <label class="filter"><span class="label">Show</span>
            <select data-filter="section">
              ${sections.map((s) => html`<option value="${s.value}" ${view.section === s.value ? "selected" : ""}>${s.label}</option>`)}
            </select></label>
        </div>`
      : null}
  </div>`;
}

export function renderMirrorsResults(state: ShellState): Markup {
  const mirrors = state.mirrors;
  const view = viewOf(state);
  const query = view.query.trim().toLowerCase();
  const section = view.section;

  if (mirrors === undefined || mirrors.kind === "absent") {
    return html`<section class="mirrors" aria-labelledby="mirrors-heading">
      <h2 class="section-heading" id="mirrors-heading">Mirrors</h2>
      <p class="section-lead">${MIRRORS_LEAD}</p>
      <p class="absence" data-field="mirrors-absent">No mirror reading is kept yet${mirrors?.kind === "absent" ? `: ${mirrors.because}` : ""}. Run <code>coherence query mirrors --refresh</code> to write one.</p>
    </section>`;
  }

  const { reading, tuning } = mirrors;
  const unread = unreadSummary(reading.unread);
  const components = state.spec.components;
  const anyActive =
    reading.alarms.length > 0 ||
    tuning.length > 0 ||
    reading.restatements.length > 0 ||
    reading.motifs.length > 0 ||
    reading.migrations.length > 0 ||
    reading.migrationsNote !== undefined;

  return html`<section class="mirrors" aria-labelledby="mirrors-heading">
    <h2 class="section-heading" id="mirrors-heading">Mirrors</h2>
    <p class="section-lead">${MIRRORS_LEAD}</p>
    <p class="mirrors-meta quiet" data-field="mirrors-meta" title="Reading took ${ms(reading.ms)} · rules digest ${reading.rules}">
      commit <code>${reading.commit.slice(0, 7)}</code> · ${stamp(reading.at)} · ${plural(reading.read, "code file", "code files")} read${unread !== null ? ` · ${unread}` : ""}
    </p>
    ${renderSummary(reading, tuning)}
    ${anyActive ? renderHowTo() : html`<p class="quiet" data-field="mirrors-clear">No duplicated definitions, repeated API patterns, or active import migrations were detected at this commit.</p>`}
    ${section === "" || section === "drifted" ? renderAlarms(reading.alarms, query) : null}
    ${section === "" ? renderTuning(tuning, query) : null}
    ${section === "" || section === "restatements" || section === "drifted" ? renderRestatements(reading, components, query, section === "drifted") : null}
    ${section === "" || section === "motifs" ? renderMotifs(reading, components, query) : null}
    ${section === "" || section === "migrations" ? renderMigrations(reading, query) : null}
    ${section === "" || section === "apart" ? renderApart(reading, components, query, section === "apart") : null}
  </section>`;
}
