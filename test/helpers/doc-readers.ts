// Shared fixture of the decisions, errata and rules tests: a temp repository with a fake ctx, two synthetic specs and a way to call `ingest`.
import { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands } from '../../src/commands/ingest.ts';
import { adoptPlanDir } from './plan-dir.ts';

const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });

export const WIDGET = '# Widget Rules\n\n## Criterios de aceptación\n\n- CA1: Un pedido sobre el límite queda retenido.\n- CA2: Se imprime una etiqueta por paquete.\n';
export const GADGET = '# Gadget Rules\n\n## Acceptance criteria\n\n- CA1: A gadget over the weight limit is rejected.\n- CA2: A receipt is printed for each gadget.\n';

/** The decision id shape of these fixtures (K1, D3): a project shape, set in the project's config like any other (the defaults are DEC/ADR/D ids). */
export const KD_CONFIG = { decisions: { id_pattern: '[KD]\\d+' } };
export function fixture(config: object = {}, opts: { plan?: boolean } = {}) {
  config = { ...KD_CONFIG, ...config };
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-docread-'))); bases.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  if (opts.plan) adoptPlanDir(dir);
  const out: string[] = [], err: string[] = [];
  const ctx = { root, cwd: root, dir, flags: {}, env: {}, config: () => config, now: () => new Date('2026-11-29T00:00:00Z'),
    io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  const put = (rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const run = async (positionals: string[]) => { out.length = 0; return (commands.ingest as { run: (c: never, a: never) => Promise<number> }).run(ctx, { values: {}, positionals } as never); };
  const specs = async () => { put('docs/specs/widget-rules.md', WIDGET); put('docs/specs/gadget-rules.md', GADGET); await run(['requirements', 'docs/specs/widget-rules.md', 'docs/specs/gadget-rules.md']); };
  return { ctx, root, dir, out, err, put, run, specs };
}
