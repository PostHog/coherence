/**
 * The Mirrors view: what the mirror reading detected in this repository.
 * Unheld restatements, git-mined migration arrows, bounded side-effect motifs,
 * closure alarms, counted-apart buckets, and live tuning proposals.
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

const STANDING_LABEL: Record<number, string> = {
  1: "already diverged",
  2: "changed apart",
  3: "changed together",
  4: "unchanged",
};

const KIND_LABEL: Record<RestatementKind, string> = {
  drift: "drift",
  subset: "subset",
  rule: "rule",
  parser: "parser",
  constant: "constant",
  copy: "copy",
};

const SECTIONS: readonly { value: MirrorsSection; label: string }[] = [
  { value: "", label: "all sections" },
  { value: "restatements", label: "restatements" },
  { value: "migrations", label: "migration arrows" },
  { value: "motifs", label: "side-effect motifs" },
  { value: "apart", label: "counted apart" },
];

export function mirrorArrowId(arrow: MigrationArrow, index: number): string {
  const tail = arrow.from.split("::").pop() ?? arrow.from;
  return `mirror-arrow-${index + 1}-${slug(tail) || "import"}`;
}

export function mirrorRestatementId(restatement: Restatement, index: number): string {
  return `mirror-restatement-${index + 1}-${slug(restatement.kind)}`;
}

export function mirrorMotifId(motif: EffectMotif, index: number): string {
  return `mirror-motif-${index + 1}-${slug(motif.primitives[0] ?? "motif") || "motif"}`;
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
  return entries.map(([ext, n]) => `${n} ${ext}`).join(", ");
}

function arrowMatches(arrow: MigrationArrow, query: string): boolean {
  return textMatches(
    query,
    arrow.from,
    arrow.to,
    arrow.language === "ts" ? "typescript ts" : "python py",
    arrow.scope || "root",
    arrow.targetFile,
    arrow.sameSymbol ? "same symbol" : "swap",
    arrow.commits,
  );
}

function restatementMatches(r: Restatement, query: string): boolean {
  return textMatches(
    query,
    r.kind,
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
    r.forms?.map((f) => `${f.kind} ${f.value}`),
  );
}

function motifMatches(m: EffectMotif, query: string): boolean {
  return textMatches(
    query,
    m.primitives,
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
    const shown = restatement.members.slice(0, 12);
    const extra = restatement.members.length - shown.length;
    return html`<p class="definition mirror-members">${shown.map(
      (m) => html`<code class="mirror-chip">${m}</code>`,
    )}${extra > 0 ? html`<span class="quiet"> +${extra} more</span>` : null}</p>`;
  }
  const text = restatement.value.length > 180 ? `${restatement.value.slice(0, 179)}…` : restatement.value;
  return html`<p class="definition mirror-value"><code>${text}</code></p>`;
}

function renderSummary(reading: ScopeMirrorsReading, tuning: readonly TuningProposal[]): Markup {
  const { counts } = reading;
  const tsArrows = reading.migrations.filter((a) => a.language === "ts").length;
  const pyArrows = reading.migrations.filter((a) => a.language === "py").length;
  const arrowParts = [
    pyArrows > 0 ? `${pyArrows} Python` : null,
    tsArrows > 0 ? `${tsArrows} TypeScript` : null,
  ].filter((p): p is string => p !== null);

  const totalMotifs = reading.motifs.length + (reading.omittedMotifs ?? 0);
  const withWrappers = reading.motifs.filter((m) => m.wrappers.length > 0).length;
  const rawSites = reading.motifs.reduce((sum, m) => sum + m.rawFiles, 0);

  return html`<div class="mirrors-summary" data-field="mirrors-summary">
    <div class="mirror-stat" data-stat="restatements">
      <p class="mirror-stat-label">Unheld restatements</p>
      <p class="mirror-stat-value">${counts.unheld}</p>
      <p class="mirror-stat-sub quiet">${counts.held} held · ${counts.testNamed} test-named · ${counts.excluded} excluded · ${counts.declared} declared${counts.unnamed > 0 ? ` · ${counts.unnamed} unnamed` : ""}</p>
    </div>
    <div class="mirror-stat" data-stat="migrations">
      <p class="mirror-stat-label">Migration arrows</p>
      <p class="mirror-stat-value">${reading.migrations.length}</p>
      <p class="mirror-stat-sub quiet">${arrowParts.length > 0 ? arrowParts.join(" · ") : "no live scoped migrations"}</p>
    </div>
    <div class="mirror-stat" data-stat="motifs">
      <p class="mirror-stat-label">Side-effect motifs</p>
      <p class="mirror-stat-value">${totalMotifs}</p>
      <p class="mirror-stat-sub quiet">${plural(withWrappers, "motif with wrapper", "motifs with wrappers")} · ${plural(rawSites, "raw file site", "raw file sites")}</p>
    </div>
    ${reading.alarms.length > 0 || tuning.length > 0
      ? html`<div class="mirror-stat" data-stat="advisories">
          <p class="mirror-stat-label">Alarms &amp; tuning</p>
          <p class="mirror-stat-value">${reading.alarms.length + tuning.length}</p>
          <p class="mirror-stat-sub quiet">${plural(reading.alarms.length, "closure alarm", "closure alarms")} · ${plural(tuning.length, "tuning proposal", "tuning proposals")}</p>
        </div>`
      : null}
  </div>`;
}

function renderAlarms(alarms: readonly Finding[], query: string): Markup | null {
  const shown = alarms.filter((f) => alarmMatches(f, query));
  if (shown.length === 0) return null;
  return html`<section class="mirrors-section mirrors-alarms" data-field="mirrors-alarms" aria-labelledby="mirrors-alarms-heading">
    <h3 class="mirrors-subhead" id="mirrors-alarms-heading">Closure alarms (${shown.length})</h3>
    <p class="quiet mirrors-sublead">Hand-kept lists of files that drifted from the import closure they mirror.</p>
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
  const shown = tuning.filter((p) => textMatches(query, p.key, p.entry, p.why));
  if (shown.length === 0) return null;
  return html`<section class="mirrors-section mirrors-tuning" data-field="mirrors-tuning" aria-labelledby="mirrors-tuning-heading">
    <h3 class="mirrors-subhead" id="mirrors-tuning-heading">Tuning proposals (${shown.length})</h3>
    <p class="quiet mirrors-sublead">Proposed from repeated declined write-time advice. Never written to config automatically; add to <code>restatements</code> in <code>.coherence/config.json</code> if deliberate.</p>
    <ul class="mirror-tuning-list">${shown.map(
      (p) => html`<li><span class="mirror-badge">${p.key}</span> <code>${p.entry}</code> <span class="quiet">— ${p.why}</span></li>`,
    )}</ul>
  </section>`;
}

function renderArrow(arrow: MigrationArrow, index: number): Markup {
  const id = mirrorArrowId(arrow, index);
  const langLabel = arrow.language === "ts" ? "TypeScript" : "Python";
  const pct = Math.round(arrow.directionality * 100);
  const delta = arrow.netDelta > 0 ? `+${arrow.netDelta}` : String(arrow.netDelta);
  return html`<article class="entry mirror-card mirror-arrow" id="${id}" data-language="${arrow.language}" data-same-symbol="${arrow.sameSymbol ? "true" : "false"}">
    <div class="margin">
      <h4 class="headword"><a href="#${id}">${arrow.scope === "" ? "root" : arrow.scope}</a></h4>
      <p class="status">
        <span class="mirror-badge" data-lang="${arrow.language}">${langLabel}</span>
        <span class="mirror-badge">${arrow.sameSymbol ? "same symbol" : "swap"}</span>
      </p>
      <p class="defined-by">${plural(arrow.files, "file", "files")} · ${plural(arrow.commits.length, "commit", "commits")}</p>
      <p class="defined-by">${pct}% forward · net ${delta}</p>
    </div>
    <div class="body">
      <p class="mirror-migration-line">
        <code class="mirror-from">${arrow.from}</code>
        <span class="mirror-arrow-glyph" aria-hidden="true">⇒</span>
        <code class="mirror-to">${arrow.to}</code>
      </p>
      ${arrow.targetFile !== undefined ? html`<p class="mirror-detail quiet"><span class="label">target file</span> <code>${arrow.targetFile}</code></p>` : null}
      <p class="mirror-detail quiet"><span class="label">commits</span> ${arrow.commits.slice(0, 8).map((sha, idx) => html`${idx > 0 ? " " : ""}<code>${sha}</code>`)}${arrow.commits.length > 8 ? html` +${arrow.commits.length - 8} more` : null}</p>
    </div>
  </article>`;
}

function renderMigrations(reading: ScopeMirrorsReading, query: string): Markup {
  const total = reading.migrations.length;
  const shown = reading.migrations.filter((a) => arrowMatches(a, query));
  return html`<section class="mirrors-section" data-field="mirrors-migrations" aria-labelledby="mirrors-migrations-heading">
    <h3 class="mirrors-subhead" id="mirrors-migrations-heading">Migration arrows (${query === "" ? total : `${shown.length} of ${total}`})</h3>
    <p class="quiet mirrors-sublead">Directional import replacements mined from git history, scoped to the folder that migrated. New imports of the old symbol inside that scope trigger write-time advice.</p>
    ${reading.migrationsNote !== undefined ? html`<p class="mirror-note" data-field="migrations-note">${reading.migrationsNote}</p>` : null}
    ${total === 0
      ? html`<p class="quiet">No live scoped migration arrows detected in recent history.</p>`
      : shown.length === 0
        ? html`<p class="quiet">No migration arrow matches “${query}”.</p>`
        : shown.map((arrow, i) => renderArrow(arrow, i))}
  </section>`;
}

function renderRestatement(r: Restatement, index: number, components: readonly SpecComponent[], bucket?: "testNamed" | "excluded" | "declared"): Markup {
  const id = bucket === undefined ? mirrorRestatementId(r, index) : `mirror-${bucket}-${index + 1}-${slug(r.kind)}`;
  const standing = r.standing === undefined ? undefined : STANDING_LABEL[r.standing];
  return html`<article class="entry mirror-card mirror-restatement" id="${id}" data-kind="${r.kind}"${r.standing !== undefined ? html` data-standing="${r.standing}"` : null}>
    <div class="margin">
      <h4 class="headword"><a href="#${id}">${KIND_LABEL[r.kind]}</a></h4>
      <p class="status">
        ${standing !== undefined ? html`<span class="mirror-badge" data-tone="${r.standing === 1 ? "warn" : "neutral"}">${standing}</span>` : null}
        ${r.crossPackage ? html`<span class="mirror-badge">cross-package</span>` : null}
        ${r.buildConfig ? html`<span class="mirror-badge">build config</span>` : null}
        ${r.idiom ? html`<span class="mirror-badge">idiom</span>` : null}
      </p>
      <p class="defined-by">${plural(r.sites.length, "site", "sites")}</p>
    </div>
    <div class="body">
      ${renderValuePreview(r)}
      ${r.odd !== undefined ? html`<p class="mirror-odd" data-field="drift-odd"><span class="label">drifted</span> <code>${r.odd.member}</code> missing at <code>${r.odd.lacks}</code></p>` : null}
      <ul class="mirror-sites">${r.sites.map(
        (site) => html`<li><code>${site.file}${site.line > 0 ? `:${site.line}` : ""}</code>${site.name !== undefined ? html` <span class="quiet">as</span> <code>${site.name}</code>` : null}${renderComponentTag(site.file, components)}</li>`,
      )}</ul>
      ${r.forms !== undefined && r.forms.length > 0
        ? html`<p class="mirror-detail quiet"><span class="label">also as</span> ${r.forms.map((f, idx) => html`${idx > 0 ? " · " : ""}${f.kind} (${plural(f.sites.length, "site", "sites")})`)}</p>`
        : null}
      ${r.test !== undefined ? html`<p class="mirror-detail quiet"><span class="label">named by test</span> <code>${r.test}</code></p>` : null}
      ${r.by !== undefined ? html`<p class="mirror-detail quiet"><span class="label">excluded by</span> <code>${r.by.key}: ${r.by.entry}</code></p>` : null}
      ${r.declared !== undefined ? html`<p class="mirror-detail quiet"><span class="label">declared</span> ${r.declared}</p>` : null}
      ${r.source !== "" ? html`<p class="mirror-source"><span class="label">single home</span> ${r.source}</p>` : null}
    </div>
  </article>`;
}

function renderRestatements(reading: ScopeMirrorsReading, components: readonly SpecComponent[], query: string): Markup {
  const shown = reading.restatements.filter((r) => restatementMatches(r, query));
  const total = reading.counts.unheld;
  return html`<section class="mirrors-section" data-field="mirrors-restatements" aria-labelledby="mirrors-restatements-heading">
    <h3 class="mirrors-subhead" id="mirrors-restatements-heading">Unheld restatements (${query === "" ? total : `${shown.length} of ${reading.restatements.length}`})</h3>
    <p class="quiet mirrors-sublead">Values, sets, regexes, and parsers repeated across files with no import, type, or test holding them equal.</p>
    ${reading.restatements.length === 0
      ? html`<p class="quiet">No unheld restatements detected.</p>`
      : shown.length === 0
        ? html`<p class="quiet">No unheld restatement matches “${query}”.</p>`
        : shown.map((r, i) => renderRestatement(r, i, components))}
    ${reading.omittedRestatements !== undefined && reading.omittedRestatements > 0
      ? html`<p class="quiet" data-field="omitted-restatements">${plural(reading.omittedRestatements, "more unheld restatement is", "more unheld restatements are")} omitted from this page; run <code>coherence query mirrors</code> to list every one.</p>`
      : null}
  </section>`;
}

function renderMotif(motif: EffectMotif, index: number, components: readonly SpecComponent[]): Markup {
  const id = mirrorMotifId(motif, index);
  return html`<article class="entry mirror-card mirror-motif" id="${id}">
    <div class="margin">
      <h4 class="headword"><a href="#${id}">${plural(motif.rawFiles, "raw file", "raw files")}</a></h4>
      <p class="status">of ${plural(motif.files, "file", "files")}</p>
      ${motif.wrappers.length > 0 ? html`<p class="defined-by">${plural(motif.wrappers.length, "existing wrapper", "existing wrappers")}</p>` : html`<p class="defined-by quiet">no shared wrapper yet</p>`}
    </div>
    <div class="body">
      <p class="definition mirror-primitives">${motif.primitives.map((p) => html`<code class="mirror-chip">${p}</code>`)}</p>
      ${motif.wrappers.length > 0
        ? html`<p class="mirror-detail"><span class="label">wrappers</span> ${motif.wrappers.map(
            (w, idx) => html`${idx > 0 ? ", " : ""}<code>${w.name}</code> <span class="quiet">(${w.file} · ${plural(w.callers, "caller", "callers")})</span>${renderComponentTag(w.file, components)}`,
          )}</p>`
        : null}
      <details class="record mirror-sites-fold">
        <summary>Function sites (${motif.sites.length})</summary>
        <ul class="mirror-sites">${motif.sites.map(
          (site) => html`<li><code>${site.file}:${site.line}</code> <code>${site.fn}</code>${site.exported ? html` <span class="mirror-badge">exported</span>` : null}${renderComponentTag(site.file, components)}</li>`,
        )}</ul>
      </details>
    </div>
  </article>`;
}

function renderMotifs(reading: ScopeMirrorsReading, components: readonly SpecComponent[], query: string): Markup {
  const shown = reading.motifs.filter((m) => motifMatches(m, query));
  const total = reading.motifs.length + (reading.omittedMotifs ?? 0);
  return html`<section class="mirrors-section" data-field="mirrors-motifs" aria-labelledby="mirrors-motifs-heading">
    <h3 class="mirrors-subhead" id="mirrors-motifs-heading">Side-effect motifs (${query === "" ? total : `${shown.length} of ${reading.motifs.length}`})</h3>
    <p class="quiet mirrors-sublead">Bounded clusters of side-effect primitives repeated across production files, highlighting existing wrappers where callers can consolidate.</p>
    ${reading.motifs.length === 0
      ? html`<p class="quiet">No repeated side-effect motifs detected.</p>`
      : shown.length === 0
        ? html`<p class="quiet">No side-effect motif matches “${query}”.</p>`
        : shown.map((m, i) => renderMotif(m, i, components))}
    ${reading.omittedMotifs !== undefined && reading.omittedMotifs > 0
      ? html`<p class="quiet" data-field="omitted-motifs">${plural(reading.omittedMotifs, "more motif is", "more motifs are")} omitted from this page; run <code>coherence query mirrors</code> to list every one.</p>`
      : null}
  </section>`;
}

function renderApartBucket(
  title: string,
  items: readonly Restatement[],
  omitted: number | undefined,
  components: readonly SpecComponent[],
  bucket: "testNamed" | "excluded" | "declared",
): Markup | null {
  if (items.length === 0 && (omitted ?? 0) === 0) return null;
  return html`<div class="mirrors-apart-group" data-bucket="${bucket}">
    <h4 class="mirrors-bucket-head">${title} (${items.length + (omitted ?? 0)})</h4>
    ${items.map((r, i) => renderRestatement(r, i, components, bucket))}
    ${omitted !== undefined && omitted > 0 ? html`<p class="quiet">and ${omitted} more in this bucket.</p>` : null}
  </div>`;
}

function renderApart(reading: ScopeMirrorsReading, components: readonly SpecComponent[], query: string, forceOpen: boolean): Markup | null {
  const testNamed = reading.testNamed.filter((r) => restatementMatches(r, query));
  const excluded = reading.excluded.filter((r) => restatementMatches(r, query));
  const declared = reading.declared.filter((r) => restatementMatches(r, query));
  const totalCount = reading.counts.testNamed + reading.counts.excluded + reading.counts.declared + reading.counts.unnamed;
  if (totalCount === 0) return null;
  const matched = testNamed.length + excluded.length + declared.length;
  if (query !== "" && matched === 0 && !forceOpen) return null;
  const open = forceOpen || query !== "";
  return html`<section class="mirrors-section" data-field="mirrors-apart" aria-labelledby="mirrors-apart-heading">
    <details class="record mirrors-apart" ${open ? "open" : ""}>
      <summary id="mirrors-apart-heading">Counted apart (${totalCount}): ${reading.counts.testNamed} test-named · ${reading.counts.excluded} excluded · ${reading.counts.declared} declared${reading.counts.unnamed > 0 ? ` · ${reading.counts.unnamed} unnamed` : ""}</summary>
      <p class="quiet mirrors-sublead">Kept visible and counted separately from unheld restatements so exclusions, test mentions, and unnamed literals never read as removed copies.</p>
      ${renderApartBucket("Named by a test", testNamed, query === "" ? reading.omittedTestNamed : undefined, components, "testNamed")}
      ${renderApartBucket("Excluded by config or rule", excluded, query === "" ? reading.omittedExcluded : undefined, components, "excluded")}
      ${renderApartBucket("Declared different on purpose", declared, query === "" ? reading.omittedDeclared : undefined, components, "declared")}
      ${reading.counts.unnamed > 0 && query === ""
        ? html`<p class="quiet" data-field="mirrors-unnamed">${plural(reading.counts.unnamed, "bare unnamed literal is", "bare unnamed literals are")} repeated across files and counted apart from named constants.</p>`
        : null}
    </details>
  </section>`;
}

export function renderMirrorsTools(state: ShellState): Markup {
  const view = viewOf(state);
  return html`<div class="view-tools">
    <label class="search">
      <span class="label">Search</span>
      <input type="search" data-search value="${view.query}" placeholder="restatement, file, migration arrow, primitive, or wrapper" autocomplete="off" spellcheck="false">
    </label>
    <div class="filters">
      <label class="filter"><span class="label">Section</span>
        <select data-filter="section">
          ${SECTIONS.map((s) => html`<option value="${s.value}" ${view.section === s.value ? "selected" : ""}>${s.label}</option>`)}
        </select></label>
    </div>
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
      <p class="section-lead">Detections from the mirror reading: unheld restatements, git-mined migration arrows, bounded side-effect motifs, and closure alarms.</p>
      <p class="absence" data-field="mirrors-absent">No mirror reading is kept yet${mirrors?.kind === "absent" ? `: ${mirrors.because}` : ""}. Run <code>coherence query mirrors --refresh</code> to write one.</p>
    </section>`;
  }

  const { reading, tuning } = mirrors;
  const unread = unreadSummary(reading.unread);
  const components = state.spec.components;

  return html`<section class="mirrors" aria-labelledby="mirrors-heading">
    <h2 class="section-heading" id="mirrors-heading">Mirrors</h2>
    <p class="section-lead">Detections from the mirror reading: unheld restatements, git-mined migration arrows, bounded side-effect motifs, and closure alarms. Advisory, never blocking.</p>
    <p class="mirrors-meta quiet" data-field="mirrors-meta">
      commit <code>${reading.commit.slice(0, 7)}</code> · ${stamp(reading.at)} · ${plural(reading.read, "code file", "code files")} read${unread !== null ? ` · unread: ${unread}` : ""} · ${ms(reading.ms)} · rules <code>${reading.rules.slice(0, 12)}</code>
    </p>
    ${renderSummary(reading, tuning)}
    ${section === "" || section === "restatements" ? renderAlarms(reading.alarms, query) : null}
    ${section === "" ? renderTuning(tuning, query) : null}
    ${section === "" || section === "migrations" ? renderMigrations(reading, query) : null}
    ${section === "" || section === "restatements" ? renderRestatements(reading, components, query) : null}
    ${section === "" || section === "motifs" ? renderMotifs(reading, components, query) : null}
    ${section === "" || section === "apart" ? renderApart(reading, components, query, section === "apart") : null}
  </section>`;
}
