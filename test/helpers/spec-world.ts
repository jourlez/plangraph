// A small project for the spec-coverage tests: a world (test/helpers/world.ts) whose tickets carry the summaries of a fixture file and whose
// repository holds the fixture documents under docs/spec/.
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './world.ts';
import type { World } from './world.ts';
import { openStore } from '../../lib/planstore.ts';

export const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'spec');
export interface FixTicket { key: string; summary: string; epic?: string; covers?: string; expect: string[]; kind: string }
export const fixTickets = (name: string): FixTicket[] => fs.readFileSync(path.join(FIX, name), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as FixTicket);

export const FLAT_PROFILE = {
  id: 'flat', path: 'docs/spec/flat-es.md', lang: 'es', strip: ['^<!-- p[aá]gina \\d+b? -->$'],
  modules: { mode: 'line', line: '^(?:M[OÓ]DULO|SUBM[OÓ]DULO)\\b', caps: true, levels: [{ match: '^M[OÓ]DULO\\b', level: 1 }, { match: '^SUBM[OÓ]DULO\\b', level: 2 }], stage: '^ETAPA\\s+([IVX]+|\\d+)$', declared: ['Despacho', 'Mantenimiento', 'Facturación', 'Reportes', 'Administración', 'Inventario'] },
  statements: { ignore_actor: '^(?:La entidad contratante|El oferente)\\b', optional: ['\\bser[ií]a deseable\\b', '\\bes deseable\\b'] },
};
export const STRUCT_PROFILE = { id: 'struct', path: 'docs/spec/structured-en.md', lang: 'en', modules: { mode: 'heading', min_heading_level: 2, max_heading_level: 3 } };
export const CLAUSES_PROFILE = { id: 'clauses', path: 'docs/spec/clauses-en.md', lang: 'en', strip: ['^Page \\d+ of \\d+$'], modules: { mode: 'line', line: '^\\d+\\.\\s+[A-Z][a-z]+$', caps: false, declared: [] } };

/** A world with the given spec profiles in config.json, the fixture documents copied in, and the ticket summaries of `tickets` written to the plan. */
export async function specWorld(opts: { profiles: object[]; tickets: FixTicket[]; docs?: string[]; extraConfig?: Record<string, unknown> }): Promise<World> {
  const w = await makeWorld({ tickets: opts.tickets.map((t) => ({ key: t.key, ...(t.epic !== undefined ? {} : {}) })), config: { spec: { documents: opts.profiles, ...(opts.extraConfig ?? {}) } } });
  fs.mkdirSync(path.join(w.root, 'docs', 'spec'), { recursive: true });
  for (const d of opts.docs ?? ['flat-es.md', 'structured-en.md']) fs.copyFileSync(path.join(FIX, d), path.join(w.root, 'docs', 'spec', d));
  const store = openStore({ dir: w.dir, root: w.root });
  const rows = store.readKind('ticket', { defaults: false }), by = new Map(opts.tickets.map((t) => [t.key, t] as const));
  store.writeKind('ticket', rows.map((r) => { const t = by.get(String(r.key)); return t === undefined ? r : { ...r, summary: t.summary, ...(t.epic !== undefined ? { labels: [t.epic] } : {}) }; }) as never);
  return w;
}

export interface FixProject { ref: string; text: string; tickets: string[] }
export const fixProject = (name: string): FixProject[] => fs.readFileSync(path.join(FIX, name), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as FixProject);
/** Writes the project requirements of a fixture as requirement nodes (source: the project's own specs) with the satisfies links of their tickets; returns ref -> node id. */
export async function addProjectRequirements(w: World, rows: readonly FixProject[]): Promise<Map<string, string>> {
  const { updateNodes } = await import('../../lib/ingest/write.ts'), { newId } = await import('../../lib/store2/layout.ts');
  const ids = new Map<string, string>(), ctx = { dir: w.dir, root: w.root };
  updateNodes(ctx, (t) => { for (const r of rows) { const id = newId('requirement', `project|${r.ref}`, () => false, 12); ids.set(r.ref, id); t.write('requirement', { id, kind: 'free', text: r.text, status: 'proposed', source: `docs/specs/project-${r.ref.toLowerCase()}.md` }); } });
  const store = openStore({ dir: w.dir, root: w.root });
  const old = store.readKind('link', { defaults: false });
  store.writeKind('link', [...old, ...rows.flatMap((r) => r.tickets.map((k) => ({ from: k, from_type: 'ticket', rel: 'satisfies', to: ids.get(r.ref) as string, to_type: 'requirement', attrs: { why: 'coverage' } })))] as never);
  return ids;
}
