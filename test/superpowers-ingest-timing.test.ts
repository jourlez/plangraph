// Timing file (Task 21A): the superpowers plan and ledger parsers stay linear on hostile lines. Each family is parsed at n and 4n characters
// in this process (min of 3); linear gives about 4x, a backtracking or quadratic regex 16x or worse. A ratio, never an absolute limit.
// The results on 1-2 MiB lines are checked in test/superpowers-ingest.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan, parseLedger } from '../lib/integrations/superpowers.ts';
import { parseRequirementsDoc } from '../lib/ingest/requirements.ts';
import { scaling } from './helpers/perf.ts';

const T1 = '\n### Task 1: x\n';
// a plan header that names two specs (rule R-b1)
const MS = '# P\n**Spec:** docs/specs/gestion-integral-residuos.md, docs/specs/tramites-en-linea.md\n### Task 1: x\n';
const FAMILIES: Record<string, (n: number) => unknown> = {
  h1Spaces: (n) => parsePlan(`# a${' '.repeat(n)}b${T1}`, 'p.md'),
  h1Hashes: (n) => parsePlan(`# a ${'#'.repeat(n)} x${T1}`, 'p.md'),
  h1Tabs: (n) => parsePlan(`# Widget${'\t'.repeat(n)}Implementation Plan${T1}`, 'p.md'),
  headingSpaces: (n) => parsePlan(`# P\n###${' '.repeat(n)}Task 1: x\n`, 'p.md'),
  consumes: (n) => parsePlan(`# P\n### Task 2: x\n**Interfaces:**\n- Consumes: Task${' '.repeat(n)}x\n`, 'p.md'),
  points: (n) => parsePlan(`# P\n### Task 1: x\n- Points: 1${' '.repeat(n)}x\n`, 'p.md'),
  comment: (n) => parsePlan(`# P\n<!--${'-'.repeat(n)}-->\n### Task 1: x\n`, 'p.md'),
  coverage: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'CA1-'.repeat(n / 4)}\n`, 'p.md'),
  coverageIds: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'AB-'.repeat(n / 3)}\n`, 'p.md'),
  // wave 2B: the paren and qualifier scans of a coverage line (the line is cut at 4000 characters first) and the label regex (whole line)
  parenOpen: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'(CA1 '.repeat(n / 5)}\n`, 'p.md'),
  parenPairs: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'(CA1) '.repeat(n / 6)}\n`, 'p.md'),
  qualifierRun: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'a-'.repeat(n / 2)}:CA1\n`, 'p.md'),
  qualifierColons: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'a:'.repeat(n / 2)}\n`, 'p.md'),
  labelSuffix: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage${' '.repeat(n)}(x):** CA1\n`, 'p.md'),
  labelOpen: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage (${'x'.repeat(n)}\n`, 'p.md'),
  labelPlain: (n) => parsePlan(`# P\n### Task 1: x\n- Covers${' \t'.repeat(n / 2)}(${'x'.repeat(n)}\n`, 'p.md', { coverageLabels: ['Covers', 'Serves', 'Spec'] }),
  labelConfigured: (n) => parsePlan(`# P\n### Task 1: x\n**Covers${' \t'.repeat(n / 2)}(\n`, 'p.md', { coverageLabels: ['Covers', 'Serves', 'Spec', 'Spec coverage x'] }),
  // the requirements-side sub-bullet scanner: an open criterion fed by many indented lines, and many open criteria with one sub-bullet each
  // (about n/4 characters, so 4n stays under the 256 KiB document cap and is really parsed)
  reqSubBullets: (n) => parseRequirementsDoc(`# G\n\n## Acceptance criteria\n\n- **CA1.**\n${'  - The system shall x.\n'.repeat(n / 96)}`, 'docs/g.md'),
  reqOpenRows: (n) => parseRequirementsDoc(`# G\n\n## Acceptance criteria\n\n${Array.from({ length: n / 128 }, (_, i) => `- **CA${i + 1}.**\n  - Text ${i}.\n`).join('')}`, 'docs/g.md'),
  reqLongSub: (n) => parseRequirementsDoc(`# G\n\n## Acceptance criteria\n\n- **CA1.**\n  - ${'a '.repeat(n / 8)}\n`, 'docs/g.md'),
  // wave 3: path and URL qualifiers (a walk back over `/` and a scheme), Consumes by a bare task id, wrapped criterion text
  qualifierPath: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'a/'.repeat(n / 2)}:CA1\n`, 'p.md'),
  qualifierUrl: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'x://'.repeat(n / 4)}:CA1\n`, 'p.md'),
  consumesBare: (n) => parsePlan(`# P\n### Task A-1: x\n### Task A-2: y\n**Interfaces:**\n- Consumes: ${'A-1 '.repeat(n / 4)}\n`, 'p.md'),
  consumesBareRun: (n) => parsePlan(`# P\n### Task A-1: x\n### Task A-2: y\n**Interfaces:**\n- Consumes: ${'A-'.repeat(n / 2)}1\n`, 'p.md'),
  reqWrapped: (n) => parseRequirementsDoc(`# G\n\n## Acceptance criteria\n\n- CA1: x\n${'  more wrapped text.\n'.repeat(n / 84)}`, 'docs/g.md'),
  reqWrappedRows: (n) => parseRequirementsDoc(`# G\n\n## Acceptance criteria\n\n${Array.from({ length: n / 128 }, (_, i) => `1. CA${i + 1}: Row\n   wrapped ${i}.\n`).join('')}`, 'docs/g.md'),
  // wave 4: rule R-b1 in a plan that names two specs, many lines so the work is not hidden by the 4000-character line cut: `;` segments, paren
  // spec words, long words and a long word run
  multiSemis: (n) => parsePlan(`${MS}${'**Spec coverage:** residuos CA1;;; CA2 (tramites); linea CA3\n'.repeat(n / 64)}`, 'p.md'),
  multiWords: (n) => parsePlan(`${MS}**Spec coverage:** ${'residuos '.repeat(n / 9)}CA1\n`, 'p.md'),
  multiParens: (n) => parsePlan(`${MS}**Spec coverage:** ${'(residuos; '.repeat(n / 11)}CA1\n`, 'p.md'),
  ledgerDots: (n) => parseLedger(`Task ${'1.'.repeat(n / 2)}`, 'l'),
  ledgerTabs: (n) => parseLedger(`Task${'\t'.repeat(n)}1: complete`, 'l'),
  ledgerId: (n) => parseLedger(`# SDD ledger \u2014 plan: a${' '.repeat(n)}b\n`, 'l'),
  ledgerParked: (n) => parseLedger(`Task 1: parked \u2014 a${' '.repeat(n)}x`, 'l'),
};

for (const [name, fn] of Object.entries(FAMILIES)) {
  test(`hostile ${name} lines parse in linear time (n vs 4n characters)`, () => {
    const s = scaling(fn, 1 << 17);
    assert.ok(s.ratio < s.maxRatio, `${name} scaling ratio ${s.ratio.toFixed(1)} (${s.small.toFixed(1)} ms at n, ${s.large.toFixed(1)} ms at 4n; linear ~4, quadratic ~16)`);
  });
}
