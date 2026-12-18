// Timing file: the spec reader and the proposer scale linearly (a ratio between two sizes in one process, never an absolute limit: test/helpers/perf.ts).
// The assertions run only under CI_SLOW=1. The proposer is measured with the tickets fixed and the requirements growing, then the other way round.
import test from 'node:test';
import assert from 'node:assert/strict';
import { specConfig } from '../lib/spec/config.ts';
import { extractSpec } from '../lib/spec/extract.ts';
import { propose } from '../lib/spec/propose.ts';
import { shippedLexicon } from '../lib/spec/lexicon.ts';
import type { Lexicon } from '../lib/spec/lexicon.ts';
import { scaling } from './helpers/perf.ts';

const SLOW = process.env.CI_SLOW === '1';
const NOUNS = ['ruta', 'vehículo', 'conductor', 'factura', 'pago', 'reporte', 'usuario', 'mantenimiento', 'alerta', 'inventario', 'orden', 'zona', 'licencia', 'turno', 'sucursal', 'cliente', 'contrato', 'tarifa', 'kilometraje', 'bitácora'];
const sentence = (i: number): string => `El sistema debe permitir gestionar ${NOUNS[i % 20]} y ${NOUNS[(i * 7 + 3) % 20]} de la ${NOUNS[(i * 11 + 5) % 20]} número ${i}.`;
const doc = (n: number): string => Array.from({ length: n }, (_, i) => `${i % 25 === 0 ? `\nMÓDULO ${NOUNS[i % 20]?.toUpperCase()} ${i}\n` : ''}${sentence(i)}`).join('\n');
const profile = specConfig({ spec: { documents: [{ id: 'g', path: 'x', lang: 'es', modules: { mode: 'line', line: '^M[OÓ]DULO\\b', caps: true } }] } }).documents[0] as NonNullable<ReturnType<typeof specConfig>['documents'][number]>;
const es = shippedLexicon('es') as Lexicon;
const reqs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `R-${i}`, text: sentence(i + 1), module: 'smod:m', moduleTitle: '', fp: `f${i}`, lang: 'es' }));
const tickets = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `T-${i}`, text: `${NOUNS[i % 20]} ${NOUNS[(i * 3) % 20]} ${NOUNS[(i * 13 + 1) % 20]} tarea ${i}`, epic: '', codeModule: '' }));
const cfg = { topK: 5, minScore: 0.15, high: 0.45, medium: 0.25, synonyms: [] as string[][], moduleMatch: true, bridge: true, prior: true };
const run = (r: number, t: number): unknown => propose({ reqs: reqs(r), tickets: tickets(t), lexicons: new Map([['es', es]]), cfg, excluded: new Set(), codeModules: new Map(), neighborEpics: new Map() });

test('extractSpec scales linearly in the size of the document', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertion' }, () => {
  const docs = new Map<number, string>();
  const d = (n: number): string => { let x = docs.get(n); if (x === undefined) { x = doc(n); docs.set(n, x); } return x; };
  const r = scaling((n) => extractSpec(d(n), profile, es), 1500);
  assert.ok(r.ratio < r.maxRatio, `ratio ${r.ratio.toFixed(1)} (small ${r.small.toFixed(1)} ms, large ${r.large.toFixed(1)} ms), allowed ${r.maxRatio}`);
});
test('propose scales linearly in the requirements, and in the tickets', { skip: SLOW ? false : 'set CI_SLOW=1 to run the timing assertion' }, () => {
  const a = scaling((n) => run(n, 1000), 400);
  assert.ok(a.ratio < a.maxRatio, `requirements: ratio ${a.ratio.toFixed(1)} (small ${a.small.toFixed(1)} ms, large ${a.large.toFixed(1)} ms), allowed ${a.maxRatio}`);
  const b = scaling((n) => run(400, n), 250);
  assert.ok(b.ratio < b.maxRatio, `tickets: ratio ${b.ratio.toFixed(1)} (small ${b.small.toFixed(1)} ms, large ${b.large.toFixed(1)} ms), allowed ${b.maxRatio}`);
});
