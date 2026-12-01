// Four project styles, invented names only, for the 2.4 features that must work on many unrelated projects:
//   a: Spanish specs with numbered `## N. Criterios de aceptación` bullets and `CA` ids, plans with plain `Spec CA1, CA2.` label lines;
//   b: an English spec with an `## Acceptance criteria` table and `AC-n` ids, plans with the bold `**Covers:**` label;
//   c: an SRS with `FR-n.m` ids under a configured `Functional requirements` heading, plans with `**Spec coverage:**`;
//   d: plans and no criteria at all.
// `styleProject(style)` writes the files into a fresh git repository (one commit) and returns its root plus the spec and plan paths.
import fs from 'node:fs';
import path from 'node:path';
import { tmp, git } from './cli-fixture.ts';

export type Style = 'a' | 'b' | 'c' | 'd';
export interface StyleProject { root: string; specs: string[]; plans: string[]; config: object }

const plan = (title: string, spec: string | null, tasks: string[]): string => `# ${title} Implementation Plan\n\n**Goal:** ${title}.\n\n${spec ? `**Spec:** ${spec}\n\n` : ''}---\n\n${tasks.map((t, i) => `### Task ${i + 1}: ${t}`).join('\n\n')}\n`;

const FILES: Record<Style, { files: Record<string, string>; specs: string[]; plans: string[]; config: object }> = {
  a: {
    specs: ['docs/specs/pagos-recurrentes.md'],
    plans: ['docs/superpowers/plans/2026-10-01-pagos.md', 'docs/superpowers/plans/2026-10-02-avisos.md'],
    config: {},
    files: {
      'docs/specs/pagos-recurrentes.md': '# Pagos recurrentes\n\n## 1. Contexto\n\nLos clientes pagan cada mes.\n\n## 4. Criterios de aceptación\n\n- CA1: El cobro se repite cada mes en la misma fecha.\n- CA2: Un cobro fallido se reintenta una vez al día siguiente.\n- CA3: El cliente recibe un aviso antes de cada cobro.\n- CA4: El cliente puede cancelar desde su perfil.\n',
      'docs/superpowers/plans/2026-10-01-pagos.md': plan('Pagos', 'docs/specs/pagos-recurrentes.md', [
        'Calendario de cobros\n\nSpec CA1. Se guarda la fecha del primer cobro.\n\n- [ ] **Step 1: Guardar la fecha**',
        'Reintentos\n\nSpec CA2. Un solo reintento.\n\n- [ ] **Step 1: Reintentar**',
        'Cancelación\n\nSpec: CA4\n\nSpec CA1 wording is ambiguous; ask the owner.\n\n- [ ] **Step 1: Cancelar**',
      ]),
      'docs/superpowers/plans/2026-10-02-avisos.md': plan('Avisos', 'docs/specs/pagos-recurrentes.md', [
        'Aviso previo\n\n- Spec CA3, CA1. Un correo dos días antes.\n\n- [ ] **Step 1: Enviar el aviso**',
      ]),
    },
  },
  b: {
    specs: ['docs/specs/export-reports.md'],
    plans: ['docs/superpowers/plans/2026-10-05-export.md'],
    config: {},
    files: {
      'docs/specs/export-reports.md': '# Export reports\n\nTeams export their reports.\n\n## Acceptance criteria\n\n| Id | Criterion |\n|----|-----------|\n| AC-1 | A report exports to CSV. |\n| AC-2 | An export names its date range. |\n| AC-3 | An empty report exports a header row only. |\n',
      'docs/superpowers/plans/2026-10-05-export.md': plan('Export', 'docs/specs/export-reports.md', [
        'CSV writer\n\n**Covers:** AC-1, AC-3\n\n- [ ] **Step 1: Write rows**',
        'Date range\n\n**Covers:** AC-2\n\n- [ ] **Step 1: Name the range**',
      ]),
    },
  },
  c: {
    specs: ['docs/srs/gadget-service.md'],
    plans: ['docs/superpowers/plans/2026-10-07-gadgets.md'],
    config: { requirements: { criteria_heading: '(?:\\d+\\.\\s+)?functional requirements', id_pattern: 'FR-\\d+(?:\\.\\d+)*' } },
    files: {
      'docs/srs/gadget-service.md': '# Gadget service SRS\n\n## 1. Scope\n\nThe gadget service.\n\n## 3. Functional requirements\n\n- FR-1.1. Gadgets are listed by name.\n- FR-1.2. A gadget can be renamed.\n- FR-2.1. A removed gadget leaves an audit row.\n',
      'docs/superpowers/plans/2026-10-07-gadgets.md': plan('Gadgets', 'docs/srs/gadget-service.md', [
        'Gadget list\n\n**Spec coverage:** FR-1.1, FR-1.2\n\n- [ ] **Step 1: List**',
        'Audit row\n\n**Spec coverage:** FR-2.1\n\n- [ ] **Step 1: Audit**',
      ]),
    },
  },
  d: {
    specs: [],
    plans: ['docs/superpowers/plans/2026-10-09-cleanup.md'],
    config: {},
    files: {
      'docs/superpowers/plans/2026-10-09-cleanup.md': plan('Cleanup', null, [
        'Remove the cache folder\n\nCovers the old layout. Spec notes are in the wiki.\n\n- [ ] **Step 1: Remove**',
        'Log rotation\n\n- [ ] **Step 1: Rotate**',
      ]),
    },
  },
};

export function styleProject(style: Style): StyleProject {
  const root = tmp(), f = FILES[style];
  for (const [p, text] of Object.entries(f.files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), text); }
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main');
  git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 'specs and plans');
  return { root, specs: f.specs, plans: f.plans, config: f.config };
}
/** Writes `.plangraph/config.json` (after `setup init`): the style's own keys merged over what init wrote. */
export function writeStyleConfig(root: string, extra: object): void {
  const file = path.join(root, '.plangraph', 'config.json');
  let cur: object = {}; try { cur = JSON.parse(fs.readFileSync(file, 'utf8')) as object; } catch { /* not written yet */ }
  fs.writeFileSync(file, `${JSON.stringify({ ...cur, ...extra }, null, 2)}\n`);
}
