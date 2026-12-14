// Timing file (Task 21A): the superpowers plan and ledger parsers stay linear on hostile lines. Each family is parsed at n and 4n characters
// in this process (min of 3); linear gives about 4x, a backtracking or quadratic regex 16x or worse. A ratio, never an absolute limit.
// The results on 1-2 MiB lines are checked in test/superpowers-ingest.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { parsePlan, parseLedger } from '../lib/integrations/superpowers.ts';
import { parseRequirementsDoc } from '../lib/ingest/requirements.ts';
import { classify } from '../lib/ingest/classify.ts';
import { parseAdrDoc } from '../lib/ingest/adr.ts';
import { scaling } from './helpers/perf.ts';

const T1 = '\n### Task 1: x\n';
// a plan header that names two specs (rule R-b1)
const MS = '# P\n**Spec:** docs/specs/gadget-integral-widgets.md, docs/specs/modulos-en-linea.md\n### Task 1: x\n';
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
  multiSemis: (n) => parsePlan(`${MS}${'**Spec coverage:** widgets CA1;;; CA2 (modulos); linea CA3\n'.repeat(n / 64)}`, 'p.md'),
  multiWords: (n) => parsePlan(`${MS}**Spec coverage:** ${'widgets '.repeat(n / 9)}CA1\n`, 'p.md'),
  multiParens: (n) => parsePlan(`${MS}**Spec coverage:** ${'(widgets; '.repeat(n / 11)}CA1\n`, 'p.md'),
  // assurance bundle: qualifier chains (`a:a:a:...:CA1`), spaces after a qualifier's colon, accented qualifier words
  qualifierChain: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'a:'.repeat(n / 2)}CA1\n`, 'p.md'),
  qualifierSpaces: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'a:   '.repeat(n / 5)}CA1\n`, 'p.md'),
  qualifierAccents: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'facturación:'.repeat(n / 12)}x CA1\n`, 'p.md'),
  // 2.1.1: parenthesised spec labels (shape C), a configured label without a colon (the sentence-end scan), the word before a ref
  multiParenLabels: (n) => parsePlan(`${MS}${'**Spec coverage:** CA1, CA2 (widgets), CA3 (modulos); CA4 (integral) CA5 (x)\n'.repeat(n / 72)}`, 'p.md'),
  multiParenLong: (n) => parsePlan(`${MS}**Spec coverage:** ${'CA1 (widgets) '.repeat(n / 15)}\n`, 'p.md'),
  colonlessSpaces: (n) => parsePlan(`# P\n### Task 1: x\n- Spec${' \t'.repeat(n / 2)}CA1\n`, 'p.md', { coverageLabels: ['Covers', 'Serves', 'Spec'] }),
  colonlessDots: (n) => parsePlan(`# P\n### Task 1: x\nSpec CA1${'. a'.repeat(n / 3)}\n`, 'p.md', { coverageLabels: ['Covers', 'Serves', 'Spec'] }),
  colonlessLines: (n) => parsePlan(`# P\n### Task 1: x\n${'Covers 6.1.2.3 x. Y\n'.repeat(n / 20)}`, 'p.md', { coverageLabels: ['Covers', 'Serves', 'Spec'] }),
  stemWords: (n) => parsePlan(`# P\n### Task 1: x\n${'**Spec coverage:** abcd-efgh CA1 a-b-c-d-e CA2\n'.repeat(n / 46)}`, 'p.md'),
  stemRun: (n) => parsePlan(`# P\n### Task 1: x\n**Spec coverage:** ${'a-'.repeat(n / 2)} ${' '.repeat(n)}CA1\n`, 'p.md'),
  // coverage tables: one huge cell, a long run of `;` segments in a task cell, many rows
  tableCell: (n) => parsePlan(`# P\n### Task 1: x\n## Spec coverage\n| CA1 | ${'1 a '.repeat(n / 4)} |\n`, 'p.md'),
  tableSegments: (n) => parsePlan(`# P\n### Task 1: x\n## Spec coverage\n| CA1 | ${'1 x; '.repeat(n / 5)} |\n`, 'p.md'),
  tableRows: (n) => parsePlan(`# P\n### Task 1: x\n## Spec coverage\n${'| CA1 | 1 |\n'.repeat(n / 12)}`, 'p.md'),
  // 2.3.4: the separator test was a cubic regex (`^\s*\|?[\s:|-]+\|?\s*$`): spaces, a pipe, spaces and a letter under a coverage heading
  tableSepSpaces: (n) => parsePlan(`# P\n### Task 1: x\n## Coverage\n${' '.repeat(n)}|${' '.repeat(n)}x\n`, 'p.md'),
  tableSepDashes: (n) => parsePlan(`# P\n### Task 1: x\n## Coverage\n| ${'- '.repeat(n / 2)}|${' -'.repeat(n / 2)} x\n`, 'p.md'),
  tableSepPipes: (n) => parsePlan(`# P\n### Task 1: x\n## Coverage\n${'| '.repeat(n / 2)}x\n${'|-'.repeat(n / 2)}\n${'| '.repeat(n / 2)}CA1\n`, 'p.md'),
  tableHeaderWide: (n) => parsePlan(`# P\n### Task 1: x\n## Coverage\n| Criterion | ${'(x '.repeat(n / 3)}) |\n| --- | --- |\n| CA1 | 1 |\n`, 'p.md'),
  // 2.3.4: the classifier's first-heading test was quadratic (`(.+?)\s*#*\s*$`) on a long run of spaces
  classifyHeadSpaces: (n) => classify('docs/x.md', `# a${' '.repeat(n)}x\r`),
  classifyHeadHashes: (n) => classify('docs/x.md', `# a${' #'.repeat(n / 2)}x\r`),
  // 2.3.4: the ADR reader (`ingest docs`, the takeover docs step): `Superseded by` then a run of spaces, and the Status/Date line search over
  // blank lines (both quadratic before). n / 8 keeps 4n under the 256 KiB document cap, so the text is really parsed.
  adrSupersededSpaces: (n) => parseAdrDoc(`# ADR 1: X\n\n## Status\n\nSuperseded by${' '.repeat(n / 8)}x\n`, 'docs/adr/0001-x.md'),
  adrSupersedRepeat: (n) => parseAdrDoc(`# ADR 1: X\n\n## Status\n\n${'supersed'.repeat(n / 64)}\n`, 'docs/adr/0001-x.md'),
  adrStatusNewlines: (n) => parseAdrDoc(`# ADR 1: X\n${'\n'.repeat(n / 8)}x\n`, 'docs/adr/0001-x.md'),
  // 2.3.4: the EARS test of a requirements paragraph (`An ... shall`) was cubic on a long sentence with no `shall`
  reqEarsSentence: (n) => parseRequirementsDoc(`# G\n\n## Requirements\n\nAn ${'a '.repeat(n / 16)}x.\n`, 'docs/g.md'),
  adrStatusSpacedLines: (n) => parseAdrDoc(`# ADR 1: X\n${' \n'.repeat(n / 16)}x\n`, 'docs/adr/0001-x.md'),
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

// 2.3.4: a hostile table line under a coverage heading (3000 spaces, a pipe, 3000 spaces, a letter; and 16 KiB variants) took 26 s in
// `ingest plan` (minutes at 16 KiB). The whole CLI run now ends well inside 2 s, in a child process with a kill timer (a hang fails at 20 s).
test('a hostile coverage-table line: ingest plan finishes in under 2 s', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-table-redos-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-table-redos-data-'));
  try {
    const BIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph');
    const pg = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL', env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: data } });
    execFileSync('git', ['init', '-q'], { cwd: root });
    assert.equal(pg('setup', 'init').status, 0);
    fs.mkdirSync(path.join(root, 'docs/superpowers/plans'), { recursive: true });
    const lines = [`${' '.repeat(3000)}|${' '.repeat(3000)}x`, `${' '.repeat(8192)}|${' '.repeat(8192)}x`, `|${' -'.repeat(8192)}|x`, `${'| '.repeat(8192)}x`];
    fs.writeFileSync(path.join(root, 'docs/superpowers/plans/hostile-table.md'), `# Hostile Table\n\n### Task 1: One\n\nx\n\n## Coverage\n\n${lines.join('\n')}\n`);
    const t0 = performance.now(), r = pg('ingest', 'plan', 'docs/superpowers/plans/hostile-table.md'), ms = performance.now() - t0;
    assert.equal(r.status, 0, `${r.stderr}${r.signal ?? ''}`);
    assert.ok(ms < 2000, `ingest plan took ${ms.toFixed(0)} ms`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }); }
});

// C3: a configured pattern that backtracks exponentially (`(a+)+$`) is refused before it is compiled, so a hostile 400-character spec line
// and plan coverage line cost nothing: the whole CLI run (ingest requirements, then ingest trace) ends well inside 1 s each, in a child
// process with a kill timer (a hang would be killed at 10 s and fail).
test('a hostile configured id pattern against 400-character lines: the CLI finishes in under 1 s', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-redos-')));
  try {
    const BIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph');
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-redos-data-'));
    const pg = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: data } });
    execFileSync('git', ['init', '-q'], { cwd: root });
    assert.equal(pg('setup', 'init').status, 0);
    const cfg = path.join(root, '.plangraph', 'config.json'), c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    fs.writeFileSync(cfg, JSON.stringify({ ...c, requirements: { id_pattern: '(a+)+$', criteria_heading: '([a-z ]+)+$' } }));
    fs.mkdirSync(path.join(root, 'docs/specs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs/specs/h.md'), `# H\n\n## ${'a'.repeat(399)}!\n\n## Acceptance criteria\n\n- ${'a'.repeat(399)}!\n- CA1: x.\n`);
    for (const args of [['ingest', 'requirements', 'docs/specs/h.md'], ['ingest', 'trace', '--dry-run']]) {
      const t0 = performance.now(), r = pg(...args), ms = performance.now() - t0;
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}${r.signal ?? ''}`);
      assert.ok(/BAD_PATTERN/.test(r.stdout), r.stdout);
      assert.ok(ms < 1000, `${args.join(' ')} took ${ms.toFixed(0)} ms`);
    }
    fs.rmSync(data, { recursive: true, force: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
