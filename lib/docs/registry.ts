// Generated documents: the generator list, build and check over an injected file interface (no real graph directory needed).
// Each generator output sits in one marker region whose fingerprint covers exactly the facts it prints plus its template version.
import type { Model, PlanConfig } from '../model.ts';
import { cmp, idText } from './fence.ts';
import { knownOf, policyFromList, policyKey, scanData, scanDocs, type DataPolicy, type Violation } from './policy.ts';
import { checkRegions, fingerprint, injectRegions, type Region, type RefusalReason, type RegionStatus } from './regions.ts';
import type { Ctx, Extras, Generator } from './types.ts';
import { docsOut } from './generators/common.ts';
import { roadmap, roadmapEpic } from './generators/roadmap.ts';
import { companyRoadmap, companyRoadmapEpic } from './generators/company-roadmap.ts';
import { rtm, rtmEpic } from './generators/rtm.ts';
import { adrIndex } from './generators/adr-index.ts';
import { status } from './generators/status.ts';
import { architecture } from './generators/architecture.ts';
import { repoPage } from './generators/repo-page.ts';
import { onboarding } from './generators/onboarding.ts';
import { releaseNotes } from './generators/release-notes.ts';
import { impact } from './generators/impact.ts';
import { modules } from './generators/modules.ts';
import { progress } from './generators/progress.ts';
import { scopeChanges } from './generators/scope-changes.ts';

export type { DataPolicy } from './policy.ts';
export { knownOf } from './policy.ts';
export type { Generator, Extras } from './types.ts';

/** The file operations a build needs. read is only called for a path that exists. */
export type FsLike = { read(path: string): string; write(path: string, text: string): void; exists(path: string): boolean; mkdirp(dir: string): void };

export const GENERATORS: readonly Generator[] = [roadmap, roadmapEpic, rtm, rtmEpic, adrIndex, status, architecture, repoPage, onboarding, releaseNotes, impact, modules, progress, scopeChanges, companyRoadmap, companyRoadmapEpic];

/** docs.include as written; absent means names and tracker text, except for committed documents (docs.commit true), which keep the private default. */
export const policyOf = (cfg: PlanConfig): DataPolicy => {
  const d = (cfg.docs ?? {}) as { include?: unknown; commit?: unknown };
  return policyFromList(d.include === undefined && d.commit !== true ? ['names', 'tracker_text'] : d.include);
};

/** The out directory must be a relative path inside the repository root. */
export function checkOut(cfg: PlanConfig): string {
  const out = docsOut(cfg);
  if (out.startsWith('/') || /^[A-Za-z]:/.test(out) || out.split('/').includes('..') || out.includes('\0') || out === '.' || out === '') {
    throw Object.assign(new Error('docs.out must be a relative path inside the repository'), { code: 'OUT_OUTSIDE_ROOT' as const });
  }
  return out;
}

export type Unit = { gen: string; path: string; title: string; region: Region; body: string; /** what the data-class scan reads, when the generator gives it (Generator.scanText) */ scan?: string };

/** Every document to write, sorted by path. */
export function planDocs(model: Model, cfg: PlanConfig, extras: Extras = {}, generators: readonly Generator[] = GENERATORS): Unit[] {
  const out = checkOut(cfg);
  const policy = policyOf(cfg);
  const units: Unit[] = [];
  for (const g of generators) {
    if (g.enabled && !g.enabled(cfg)) continue;
    const keys = g.keys ? g.keys(model, extras, cfg) : [undefined];
    for (const key of keys) {
      const c: Ctx = key === undefined ? { extras, cfg, policy } : { extras, cfg, policy, key };
      const fp = fingerprint([...g.inputs(model, c), `policy:${policyKey(policy)}`], g.v);
      const id = key === undefined ? g.id : `${g.id}.${key}`;
      // The body is rendered on first use only (memoized): a check or an unchanged document compares the fingerprint and never pays for the render, which dominates a large graph.
      let body: string | undefined;
      const region = { id, fp, v: g.v } as Region;
      Object.defineProperty(region, 'body', { enumerable: true, get: () => (body ??= g.render(model, policy, c)) });
      const unit = { gen: g.id, path: `${out}/${g.out(cfg, key)}`, title: g.title(key), region } as Unit;
      Object.defineProperty(unit, 'body', { enumerable: true, get: () => region.body });
      if (g.scanText) { let scan: string | undefined; Object.defineProperty(unit, 'scan', { enumerable: true, get: () => (scan ??= g.scanText?.(model, policy, c)) }); }
      units.push(unit);
    }
  }
  return units.sort((a, b) => cmp(a.path, b.path));
}

export type BuildResult = {
  written: string[];
  refused: { path: string; id: string; reason: RefusalReason }[];
  violations: (Violation & { id: string })[];
};

const dirOf = (p: string): string => p.slice(0, p.lastIndexOf('/'));
const head = (title: string): string => `${title}\n`;

/** Build every document. A violation in any document stops the whole build before anything is written. */
export function buildDocs(model: Model, cfg: PlanConfig, fs: FsLike, extras: Extras = {}, opts: { force?: boolean; generators?: readonly Generator[]; only?: (u: Unit) => boolean } = {}): BuildResult {
  const units = planDocs(model, cfg, extras, opts.generators).filter((u) => opts.only === undefined || opts.only(u));
  const policy = policyOf(cfg);
  const known = knownOf(model, extras);
  const violations: BuildResult['violations'] = [];
  for (const u of units) for (const v of u.scan === undefined ? scanDocs(u.body, policy, known) : scanData(u.body, u.scan, policy, known)) violations.push({ ...v, id: u.region.id });
  const res: BuildResult = { written: [], refused: [], violations };
  if (violations.length > 0) return res;
  for (const u of units) {
    const had = fs.exists(u.path);
    const before = had ? fs.read(u.path) : head(u.title);
    const r = injectRegions(before, [u.region], opts.force ? { force: true } : {});
    for (const f of r.refused) res.refused.push({ path: u.path, id: f.id, reason: f.reason });
    if (r.refused.length === 0 && (r.changed.length > 0 || !had)) {
      fs.mkdirp(dirOf(u.path));
      fs.write(u.path, r.text);
      res.written.push(u.path);
    }
  }
  return res;
}

export type CheckRow = { path: string; id: string; status: RegionStatus };
/** Regenerate and compare: every region is fresh, stale, edited or missing. ok is true when all are fresh. */
export function checkDocs(model: Model, cfg: PlanConfig, fs: FsLike, extras: Extras = {}, opts: { generators?: readonly Generator[] } = {}): { ok: boolean; rows: CheckRow[] } {
  const rows: CheckRow[] = [];
  for (const u of planDocs(model, cfg, extras, opts.generators)) {
    if (!fs.exists(u.path)) { rows.push({ path: u.path, id: u.region.id, status: 'missing' }); continue; }
    for (const r of checkRegions(fs.read(u.path), [u.region])) rows.push({ path: u.path, id: r.id, status: r.status });
  }
  return { ok: rows.every((r) => r.status === 'fresh'), rows };
}

/** One line per document: path and generator id, for `docs list`. */
export const listDocs = (model: Model, cfg: PlanConfig, extras: Extras = {}, generators: readonly Generator[] = GENERATORS): string[] =>
  planDocs(model, cfg, extras, generators).map((u) => `${idText(u.path)} ${u.gen}`);

export type AutoResult = BuildResult & { rebuilt: number; kept: number; skipped: number };
/** The unattended rebuild: a document that does not exist yet (the owner never built it) is skipped, one with a hand-edited region is kept as it is, a stale one is rebuilt.
 *  Never forced. `kept` counts edited regions, `skipped` the documents (or regions) not built yet. */
export function autoBuild(model: Model, cfg: PlanConfig, fs: FsLike, extras: Extras = {}, opts: { generators?: readonly Generator[] } = {}): AutoResult {
  const rows = checkDocs(model, cfg, fs, extras, opts).rows, by = new Map<string, RegionStatus[]>();
  for (const r of rows) by.set(r.path, [...(by.get(r.path) ?? []), r.status]);
  const rebuild = new Set([...by].filter(([, st]) => st.includes('stale') && !st.includes('edited') && !st.includes('missing')).map(([p]) => p));
  const res = rebuild.size ? buildDocs(model, cfg, fs, extras, { ...opts, only: (u) => rebuild.has(u.path) }) : { written: [], refused: [], violations: [] };
  return { ...res, rebuilt: res.written.length, kept: rows.filter((r) => r.status === 'edited').length, skipped: rows.filter((r) => r.status === 'missing').length };
}
