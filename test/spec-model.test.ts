// The pure parts of spec coverage: the coverage states, the ingest plan, the proposer, the draft profile and the files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { byModule, coverage, resolveSuccessor } from '../lib/spec/coverage.ts';
import type { CovLink, CovReq, CovTicket } from '../lib/spec/coverage.ts';
import { planIngest } from '../lib/spec/ingest.ts';
import { propose, tokenize } from '../lib/spec/propose.ts';
import type { PropReq, PropTicket } from '../lib/spec/propose.ts';
import { draftProfile } from '../lib/spec/draft.ts';
import { specConfig } from '../lib/spec/config.ts';
import { buildLexicon, lexiconFor, shippedLexicon, stemWord } from '../lib/spec/lexicon.ts';
import { quotes } from '../lib/spec/text.ts';
import type { Lexicon } from '../lib/spec/lexicon.ts';
import { addDecision, latestDecisions, mergeSpecModules, readProposals, readSpecDecisions, readSpecModules, writeProposals, writeSpecDecisions, writeSpecModules } from '../lib/spec/store.ts';
import type { SpecDecision, SpecModule } from '../lib/spec/store.ts';
import { FIX, fixTickets, FLAT_PROFILE, STRUCT_PROFILE } from './helpers/spec-world.ts';

// ---------------------------------------------------------------- coverage states
const req = (id: string, over: Partial<CovReq> = {}): CovReq => ({ id, module: 'smod:m', stage: '', line: 1, strength: 'mandatory', fp: `fp-${id}`, text: `text ${id}`, ...over });
const tk = (key: string, over: Partial<CovTicket> = {}): CovTicket => ({ key, done: false, proven: false, ignored: false, sp: 1, sprintEnd: null, ...over });
const link = (from: string, to: string, attrs: Record<string, unknown> = {}): CovLink => ({ from, to, attrs: { why: 'spec-confirmed', covers: 'full', ...attrs } });
const dec = (over: Partial<SpecDecision>): SpecDecision => ({ req: 'R', ticket: '', decision: 'accepted', covers: 'full', by: 'u', at: '2027-01-01', why: '', ...over });
const states = (reqs: CovReq[], links: CovLink[], tickets: CovTicket[], decisions: SpecDecision[] = [], pending: string[] = [], replaced: [string, string][] = []) =>
  Object.fromEntries(coverage({ reqs, links, decisions, tickets: new Map(tickets.map((t) => [t.key, t])), pending: new Set(pending) }, new Map(replaced)).map((r) => [r.id, `${r.state}${r.suspect ? '+suspect' : ''}`]));

test('coverage states: covered, partial, pending, uncovered, waived, informational', () => {
  const reqs = [req('A'), req('B'), req('C'), req('D'), req('E'), req('F'), req('G', { strength: 'informational' }), req('H'), req('I')];
  const s = states(reqs, [link('T1', 'A'), link('T2', 'B', { covers: 'partial' }), link('T3', 'E', { covers: 'partial' }), link('T4', 'E', { covers: 'partial' }), link('T1', 'I', { why: 'coverage' })], [tk('T1'), tk('T2'), tk('T3'), tk('T4')],
    [dec({ req: 'E', decision: 'accepted', covers: 'full' }), dec({ req: 'F', decision: 'waived', why: 'out of scope' }), dec({ req: 'H', decision: 'rejected', ticket: 'T1', covers: '' })], ['C']);
  assert.deepEqual(s, { A: 'covered', B: 'partial', C: 'pending', D: 'uncovered', E: 'covered', F: 'waived', G: 'informational', H: 'uncovered', I: 'covered' });
});
test('coverage: a skipped or removed ticket is not counted, a link to an unknown ticket is not counted', () => {
  assert.deepEqual(states([req('A'), req('B')], [link('T1', 'A'), link('T9', 'B')], [tk('T1', { ignored: true })]), { A: 'uncovered', B: 'uncovered' });
  assert.deepEqual(states([req('A')], [link('T1', 'A'), link('T2', 'A')], [tk('T1', { ignored: true }), tk('T2')]), { A: 'covered' });
});
test('coverage: a text change makes the link suspect: partial until it is confirmed again', () => {
  assert.deepEqual(states([req('A', { fp: 'new' })], [link('T1', 'A', { fp: 'old' })], [tk('T1')]), { A: 'partial+suspect' });
  assert.deepEqual(states([req('A', { fp: 'same' })], [link('T1', 'A', { fp: 'same' })], [tk('T1')]), { A: 'covered' });
  assert.deepEqual(states([req('A', { fp: 'x' })], [link('T1', 'A', { fp: 'x' }), link('T2', 'A', { fp: 'old' })], [tk('T1'), tk('T2')]), { A: 'covered+suspect' });
  assert.deepEqual(states([req('B')], [link('T1', 'A')], [tk('T1')], [], [], [['A', 'B']]), { B: 'partial+suspect' }, 'a link to a statement that was replaced follows it, as suspect');
  assert.deepEqual(states([req('B')], [link('T1', 'Z')], [tk('T1')], [], [], [['A', 'B']]), { B: 'uncovered' });
});
test('coverage: the done axis is separate; the same tickets show implemented or verified', () => {
  const rows = coverage({ reqs: [req('A'), req('B'), req('C'), req('D')], links: [link('T1', 'A'), link('T2', 'B'), link('T3', 'C')], decisions: [], tickets: new Map([tk('T1', { done: true }), tk('T2', { done: true, proven: true }), tk('T3')].map((t) => [t.key, t])), pending: new Set() });
  assert.deepEqual(rows.map((r) => `${r.state}/${r.done}`), ['covered/implemented', 'covered/verified', 'covered/open', 'uncovered/none']);
});
test('coverage through the chain: covered, partial, specified, suspect on either text, a tender statement replaced, the layers', () => {
  const targets = new Map([['P1', { fp: 'tp1', tickets: ['T1', 'T2'] }], ['P2', { fp: 'tp2', tickets: [] }], ['P3', { fp: 'tp3', tickets: ['T1'] }]]);
  const d = (req: string, ticket: string, over: Partial<SpecDecision> = {}): SpecDecision => dec({ req, ticket, kind: 'requirement', fp: `fp-${req}`, tfp: `t${ticket.toLowerCase()}`, ...over });
  const reqs = [req('A'), req('B'), req('C'), req('D'), req('E'), req('F'), req('G', { fp: 'new' }), req('H')];
  const rows = coverage({ reqs, links: [], tickets: new Map([tk('T1', { done: true }), tk('T2')].map((t) => [t.key, t])), pending: new Set(['H']), targets,
    decisions: [d('A', 'P1'), d('B', 'P1', { covers: 'partial' }), d('C', 'P2'), d('D', 'P1', { tfp: 'old' }), d('E', 'P9'), dec({ req: 'F', ticket: 'P3', decision: 'accepted', covers: 'full' }), d('G', 'P1', { fp: 'old' }), d('H', 'P1', { decision: 'rejected', covers: '' })] });
  assert.deepEqual(rows.map((r) => `${r.id}:${r.state}${r.suspect ? '+suspect' : ''}:${r.tickets.join(',')}:${r.via.join(',')}`),
    ['A:covered:T1,T2:P1', 'B:partial:T1,T2:P1', 'C:specified::P2', 'D:partial+suspect:T1,T2:P1', 'E:specified+suspect::P9', 'F:uncovered::', 'G:partial+suspect:T1,T2:P1', 'H:pending::']);
  assert.equal(rows[0]?.done, 'open', 'one of the tickets is not done');
  const replaced = coverage({ reqs: [req('B')], links: [], tickets: new Map([tk('T1')].map((t) => [t.key, t])), pending: new Set(), targets, decisions: [d('A', 'P3', { fp: 'fp-A' })] }, new Map([['A', 'B']]));
  assert.equal(`${replaced[0]?.state}+${replaced[0]?.suspect}`, 'partial+true', 'a decision made for a replaced statement follows it, as suspect');
  const mods = byModule(rows, [{ id: 'smod:m', doc: 'd', title: 'M', stage: '' }], new Map([tk('T1', { done: true }), tk('T2')].map((t) => [t.key, t])), new Map());
  assert.deepEqual([mods[0]?.bridged, mods[0]?.reaching, mods[0]?.finished, mods[0]?.specified], [6, 4, 0, 2]);
});
test('resolveSuccessor follows replaced ids, never in a loop, at most ten steps', () => {
  const next = new Map([['A', 'B'], ['B', 'C'], ['C', 'A']]);
  assert.equal(resolveSuccessor('A', next), 'C');
  assert.equal(resolveSuccessor('X', next), 'X');
  const chain = new Map(Array.from({ length: 20 }, (_, i) => [`n${i}`, `n${i + 1}`] as const));
  assert.equal(resolveSuccessor('n0', chain), 'n10');
});
test('byModule: counts, percentages, points counted once per ticket, ready date, deadline and late', () => {
  const reqs = [req('A', { module: 'smod:d.m1' }), req('B', { module: 'smod:d.m1' }), req('C', { module: 'smod:d.m1' }), req('D', { module: 'smod:d.m1', strength: 'informational' }), req('E', { module: 'smod:d.m1' }),
    req('F', { module: 'smod:d.m2' }), req('G', { module: '' }), req('H', { module: 'smod:d.m3.sub' })];
  const tickets = new Map([tk('T1', { done: true, sp: 5, sprintEnd: '2027-02-10' }), tk('T2', { sp: 3, sprintEnd: null }), tk('T3', { sp: null, sprintEnd: '2027-01-01' })].map((t) => [t.key, t] as const));
  const rows = coverage({ reqs, links: [link('T1', 'A'), link('T1', 'B'), link('T2', 'C', { covers: 'partial' }), link('T3', 'F')], decisions: [dec({ req: 'E', decision: 'waived', why: 'n/a' })], tickets, pending: new Set() });
  const mods = byModule(rows, [{ id: 'smod:d.m1', doc: 'd', title: 'One', stage: 'I' }, { id: 'smod:d.m2', doc: 'd', title: 'Two', stage: '' }, { id: 'smod:d.m3', doc: 'd', title: 'Three', stage: '' }, { id: 'smod:d.m3.sub', doc: 'd', title: 'Sub', stage: '' }, { id: 'smod:d.empty', doc: 'd', title: 'Empty', stage: 'II' }],
    tickets, new Map([['d|I', '2027-02-01'], ['*|II', '2027-12-31']]));
  const one = mods.find((m) => m.module === 'smod:d.m1');
  assert.deepEqual({ ...one }, { module: 'smod:d.m1', title: 'One', stage: 'I', reqs: 4, mandatory: 4, covered: 2, partial: 1, specified: 0, bridged: 0, reaching: 3, finished: 2, uncovered: 0, pending: 0, waived: 1, informational: 1, fragment: 0, suspect: 0, pctCovered: 67, pctDone: 100, pts: 8, ptsDone: 5, ready: '2027-02-10', unplanned: 1, deadline: '2027-02-01', late: true });
  assert.equal(mods.find((m) => m.module === 'smod:d.m2')?.late, null, 'no stage, no deadline');
  assert.equal(mods.find((m) => m.module === 'smod:d.m2')?.pts, 0, 'a ticket with no points adds none');
  assert.equal(mods.find((m) => m.module === 'smod:d.empty')?.deadline, '2027-12-31', 'a deadline for any document');
  assert.equal(mods.find((m) => m.module === 'smod:d.empty')?.pctCovered, null);
  assert.equal(mods.find((m) => m.module === 'smod:d.m3'), undefined, 'a parent with nothing of its own is left out');
  assert.equal(mods.at(-1)?.module, '', 'unplaced comes last');
  assert.equal(mods.find((m) => m.module === '')?.title, '(unplaced)');
  assert.equal(byModule(rows, [], tickets, new Map()).find((m) => m.module === 'smod:d.m1')?.title, 'smod:d.m1', 'a module with no row is named by its id');
  assert.equal(byModule([], [], tickets, new Map()).length, 0, 'an empty unplaced group is left out');
  const ok = byModule(coverage({ reqs: [req('A', { module: 'm' })], links: [link('T1', 'A')], decisions: [], tickets: new Map([['T1', tk('T1', { sprintEnd: '2027-01-01' })]]), pending: new Set() }), [{ id: 'm', doc: 'd', title: 'M', stage: 'I' }], new Map([['T1', tk('T1', { sprintEnd: '2027-01-01' })]]), new Map([['d|I', '2027-02-01']]));
  assert.equal(ok[0]?.late, false);
});

// ---------------------------------------------------------------- ingest plan
const node = (id: string, text: string, over: Record<string, unknown> = {}) => ({ id, text, doc: 'd', module: 'smod:m', status: 'proposed', ...over });
test('planIngest: created, same, changed; a rerun changes nothing', () => {
  const fresh = [node('R-1', 'uno dos tres'), node('R-2', 'cuatro cinco seis')];
  const first = planIngest([], 'd', fresh, false);
  assert.deepEqual([first.created, first.changed, first.same, first.writes.length], [2, 0, 0, 2]);
  const again = planIngest(first.writes, 'd', fresh, false);
  assert.deepEqual([again.created, again.changed, again.same, again.writes.length], [0, 0, 2, 0]);
  const moved = planIngest(first.writes, 'd', [node('R-1', 'uno dos tres', { line: 9 }), fresh[1] as never], false);
  assert.deepEqual([moved.changed, moved.same], [1, 1]);
});
test('planIngest: an edited statement is gone and replaced; the old one names the new one; a dropped node comes back', () => {
  const old = [node('R-1', 'el sistema debe calcular la ruta mas corta entre dos puntos'), node('R-2', 'otra cosa distinta por completo aqui'), node('R-3', 'tercera cosa', { module: 'smod:other' })];
  const p = planIngest(old, 'd', [node('R-1b', 'el sistema debe calcular la ruta mas rapida entre dos puntos'), node('R-3b', 'tercera cosa y mas')], false);
  assert.deepEqual([p.created, p.gone, p.superseded], [2, 3, 1]);
  const g1 = p.writes.find((n) => n.id === 'R-1');
  assert.deepEqual({ gone: g1?.gone, sup: g1?.superseded_by }, { gone: true, sup: 'R-1b' });
  assert.equal(p.writes.find((n) => n.id === 'R-2')?.superseded_by, undefined);
  assert.equal(p.writes.find((n) => n.id === 'R-3')?.superseded_by, undefined, 'another module is not a candidate');
  const kept = planIngest(p.writes.filter((n) => n.gone === true), 'd', [], false);
  assert.equal(kept.gone, 0, 'already gone: not counted again');
  const pruned = planIngest([...old], 'd', [], true);
  assert.deepEqual([pruned.dropped, pruned.writes.every((n) => n.status === 'dropped' && n.gone === true)], [3, true]);
  const back = planIngest(pruned.writes, 'd', [node('R-1', 'el sistema debe calcular la ruta mas corta entre dos puntos')], false);
  assert.equal(back.writes[0]?.status, 'proposed');
  assert.equal(back.writes[0]?.gone, undefined);
  const none = planIngest([node('R-9', 'x', { status: undefined })], 'd', [node('R-9', 'x')], false);
  assert.equal(none.writes[0]?.status, 'proposed');
  const tie = planIngest([node('R-1', 'a b c d')], 'd', [node('R-9', 'a b c d e'), node('R-2', 'a b c d e')], false);
  assert.equal(tie.writes.find((n) => n.id === 'R-1')?.superseded_by, 'R-2', 'a tie goes to the lower id');
  const other = planIngest([node('R-1', 'x', { doc: 'other' })], 'd', [], false);
  assert.equal(other.gone, 0, 'a node of another document is not touched');
  const taken = planIngest([node('R-1', 'a b c d e f'), node('R-2', 'a b c d e f')], 'd', [node('R-3', 'a b c d e f g')], false);
  assert.equal(taken.superseded, 1, 'a new statement replaces one old one');
});

// ---------------------------------------------------------------- the proposer
const lexes = new Map<string, Lexicon>([['es', shippedLexicon('es') as Lexicon], ['en', shippedLexicon('en') as Lexicon]]);
const baseCfg = { topK: 5, minScore: 0.15, high: 0.45, medium: 0.25, synonyms: [] as string[][], moduleMatch: true, bridge: false, prior: false };
const pr = (id: string, text: string, over: Partial<PropReq> = {}): PropReq => ({ id, text, module: 'smod:m', moduleTitle: '', fp: `fp-${id}`, lang: 'es', ...over });
const pt = (key: string, text: string, over: Partial<PropTicket> = {}): PropTicket => ({ key, text, epic: '', codeModule: '', ...over });
const run = (reqs: PropReq[], tickets: PropTicket[], over: Record<string, unknown> = {}) => propose({ reqs, tickets, lexicons: lexes, cfg: { ...baseCfg, ...(over.cfg as object | undefined) }, excluded: (over.excluded as Set<string>) ?? new Set(), codeModules: (over.codeModules as Map<string, string>) ?? new Map(), neighborEpics: (over.neighborEpics as Map<string, Set<string>>) ?? new Map() });

test('tokenize: folded, stemmed, stop words and short words dropped, pairs added, synonym groups replace words', () => {
  const lex = shippedLexicon('es');
  const t = tokenize('Los vehículos deberán asignarse a rutas; ruta 7', lex, new Map([['rutas', '~g0'], ['ruta', '~g0']]));
  assert.deepEqual([...t.terms.keys()].sort(), ['7', '~g0', '~g0_7', 'asign', 'asign_~g0', 'deberan', 'deberan_asign', 'vehicul', 'vehicul_deberan', '~g0_~g0'].sort());
  assert.deepEqual([...t.groups], ['~g0']);
  assert.deepEqual([...tokenize('a b', null, new Map()).terms.keys()], []);
  assert.deepEqual([...tokenize('xx yy', null, new Map()).terms.keys()].sort(), ['xx', 'xx_yy', 'yy']);
});
test('propose: the same job ranks first; nothing below the floor; rank, score and fingerprints', () => {
  const rows = run([pr('R1', 'El sistema debe programar los mantenimientos preventivos por kilometraje'), pr('R2', 'Los vehículos deben asignarse a rutas')], [pt('T1', 'Programar mantenimiento preventivo por kilometraje'), pt('T2', 'Asignar rutas a vehículos'), pt('T3', 'Cambiar el logotipo del sitio')]);
  assert.deepEqual(rows.map((r) => `${r.req}>${r.ticket}`), ['R1>T1', 'R2>T2']);
  assert.ok(rows.every((r) => r.rank === 1 && r.score >= 0.15 && r.fp_req === `fp-${r.req}` && r.fp_ticket.length === 16));
  assert.equal(JSON.stringify(run([pr('R1', 'x y z')], [])), '[]');
  assert.deepEqual(run([pr('R0', 'de la')], [pt('T', 'de la')]), [], 'a text with no terms proposes nothing');
});
test('propose: deterministic, sorted, byte-identical on a rerun', () => {
  const reqs = Array.from({ length: 12 }, (_, i) => pr(`R${i}`, `El sistema debe gestionar el módulo ${i % 3} de reportes y facturas`));
  const tickets = Array.from({ length: 12 }, (_, i) => pt(`T${i}`, `Reportes y facturas del módulo ${i % 4}`));
  assert.equal(JSON.stringify(run(reqs, tickets)), JSON.stringify(run([...reqs].reverse(), [...tickets].reverse())));
});
test('propose: a rejected or already linked pair is never proposed', () => {
  const reqs = [pr('R1', 'Programar mantenimientos preventivos por kilometraje')], tickets = [pt('T1', 'Programar mantenimientos preventivos por kilometraje')];
  assert.equal(run(reqs, tickets).length, 1);
  assert.equal(run(reqs, tickets, { excluded: new Set(['R1\u0000T1']) }).length, 0);
});
test('propose: no high from the lexical score alone without a margin; a near tie is ambiguous, an exact tie has no top pick', () => {
  const r = [pr('R1', 'Avisar al despachador cuando un vehículo se desvíe de la ruta asignada')];
  const near = run(r, [pt('T1', 'Avisar al despachador cuando el vehículo se desvíe de la ruta'), pt('T2', 'Avisar al despachador cuando el vehículo se desvíe de la ruta asignada')]);
  assert.ok(near.length === 2 && near.every((x) => x.conf !== 'high'));
  const tie = run(r, [pt('T1', 'Avisar al despachador cuando un vehículo se desvíe de la ruta asignada'), pt('T2', 'Avisar al despachador cuando un vehículo se desvíe de la ruta asignada')]);
  assert.ok(tie.length === 2 && tie.every((x) => x.ambiguous === true && x.conf === 'low'));
  const clear = run(r, [pt('T1', 'Avisar al despachador cuando un vehículo se desvíe de la ruta asignada'), pt('T2', 'Avisar al despachador de algo ajeno')]);
  assert.equal(clear[0]?.conf, 'high');
  assert.ok(clear.slice(1).every((x) => x.conf !== 'high'), 'only the best can be high');
});
test('propose: module and epic signals add to the score and allow high; a broad ticket loses a band', () => {
  const r = [pr('R1', 'Avisar al despachador cuando un vehículo se desvíe de la ruta')];
  const boosted = run(r, [pt('T1', 'Avisar al despachador cuando el vehículo se desvíe', { codeModule: 'mod:x', epic: 'E1' }), pt('T2', 'Avisar al despachador cuando el vehículo salga de su ruta')],
    { codeModules: new Map([['smod:m', 'mod:x']]), neighborEpics: new Map([['smod:m', new Set(['E1'])]]) });
  assert.deepEqual(boosted[0]?.signals, ['lexical', 'module', 'epic']);
  assert.ok((boosted[0]?.score ?? 0) > (boosted[1]?.score ?? 1));
  const broad = run(Array.from({ length: 7 }, (_, i) => pr(`R${i}`, `Avisar al despachador de la ruta ${i}`)), [pt('T1', 'Avisar al despachador de la ruta')]);
  assert.equal(broad.length, 7);
  assert.ok(broad.every((x) => x.conf !== 'high'), 'a ticket proposed to more than five requirements loses a band');
  assert.ok(run([pr('R1', 'Avisar al despachador de la ruta 1')], [pt('T1', 'Avisar al despachador de la ruta')], { cfg: { moduleMatch: false } }).length === 1);
});
test('propose: a ticket in another language is capped at low unless a synonym joins the texts', () => {
  const r = [pr('R1', 'El sistema deberá ofrecer una API REST con salida JSON para integrarse con otros sistemas')];
  const t = [pt('T1', 'Offer a REST API with JSON output to integrate with other systems of the entity'), pt('F1', 'Update the marketing landing page'), pt('F2', 'Migrate the staging database server'), pt('F3', 'Train the sales team on the catalog'), pt('F4', 'Rotate the signing certificates')];
  const plain = run(r, t);
  assert.equal(plain.length, 1);
  assert.equal(plain[0]?.conf, 'low');
  const syn = run(r, t, { cfg: { synonyms: [['sistemas', 'systems'], ['ofrecer', 'offer']] } });
  assert.ok(syn[0]?.signals.includes('synonym'));
  assert.notEqual(syn[0]?.conf, 'low');
});

test('propose, the bridge: character four-grams give a cross-language pair a weak candidate, never high', () => {
  const r = [pr('R1', 'Configuración')], t = [pt('T1', 'Configuration'), pt('F1', 'Update the marketing landing page'), pt('F2', 'Migrate the staging database server'), pt('F3', 'Train the sales team on the catalog'), pt('F4', 'Rotate the signing certificates')];
  assert.equal(run(r, t).length, 0, 'no shared word: no candidate');
  const rows = run(r, t, { cfg: { bridge: true } });
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0]?.conf, 'high', 'a bridge is a weak signal: never high');
});
test('propose, the module prior: tickets of the epic that reads like the module are admitted below the floor and boosted, and only those', () => {
  const reqs = [pr('R1', 'Calcular la planilla de salarios mensual', { module: 'smod:m1', moduleTitle: 'MÓDULO DE PLANILLAS' }), pr('R2', 'Registrar el inventario de bodega', { module: 'smod:m2', moduleTitle: 'MÓDULO DE INVENTARIO' })];
  const tickets = [pt('T1', 'Payroll run salarios', { epic: 'E1' }), pt('T2', 'Payroll deductions planilla', { epic: 'E1' }), pt('T3', 'Warehouse stock bodega', { epic: 'E2' }), pt('T4', 'Salarios del portal web', { epic: 'E3' })];
  const off = run(reqs, tickets, { cfg: { minScore: 0.3 } }), on = run(reqs, tickets, { cfg: { minScore: 0.3, prior: true } });
  assert.equal(off.length, 0);
  assert.deepEqual(on.map((x) => `${x.req}>${x.ticket}`), ['R1>T2']);
  const prior = on.filter((x) => x.signals.includes('prior'));
  assert.equal(prior.length, 1, 'the ticket of the matching epic carries the signal');
  assert.ok(!on.some((x) => x.ticket === 'T4'), 'a ticket of another epic is not admitted');
});

// ---- recall on the fixture tickets (the design's gate): the clear and partial matches are in the top 5, and the ambiguous pair has no high
test('recall at 5 on the Spanish fixture: every clear and partial match, no high for the ambiguous pair, the English ticket capped', async () => {
  const { extractSpec } = await import('../lib/spec/extract.ts');
  const c = specConfig({ spec: { documents: [FLAT_PROFILE] } });
  const r = extractSpec(fs.readFileSync(path.join(FIX, 'flat-es.md'), 'utf8'), c.documents[0] as never, lexiconFor('es'));
  const live = r.nodes.filter((n) => n.strength !== 'informational');
  const reqs = live.map((n) => pr(n.id, String(n.text), { module: String(n.module), moduleTitle: r.modules.find((m) => m.id === n.module)?.title ?? '', fp: String(n.fp) }));
  const tickets = fixTickets('flat-es.work-items.jsonl'), rows = run(reqs, tickets.map((t) => pt(t.key, `${t.summary} ${t.epic ?? ''}`)), { cfg: { bridge: true } });
  let want = 0, got = 0;
  for (const t of tickets.filter((x) => x.kind === 'clear' || x.kind === 'partial')) {
    for (const frag of t.expect) {
      want++;
      const id = live.find((n) => String(n.text).toLowerCase().includes(frag))?.id;
      if (id !== undefined && rows.some((x) => x.req === id && x.ticket === t.key && x.rank <= 5)) got++;
    }
  }
  assert.ok(want >= 6 && got / want >= 0.9, `recall@5 ${got}/${want}`);
  const amb = live.find((n) => /avise al despachador/.test(String(n.text)))?.id;
  assert.ok(rows.filter((x) => x.req === amb && /FL-[78]/.test(x.ticket)).every((x) => x.conf !== 'high'), 'no high for the ambiguous pair');
  assert.ok(rows.filter((x) => x.ticket === 'FL-9').every((x) => x.conf === 'low'), 'the English ticket is capped');
  assert.ok(rows.filter((x) => /FL-1[012]/.test(x.ticket)).every((x) => x.conf === 'low'), 'unrelated tickets never go above low');
});

// ---------------------------------------------------------------- the draft profile
test('draft: a flat document gets module lines, stage lines, a strip pattern and a declared list; a structured one gets heading levels', () => {
  const flat = draftProfile(fs.readFileSync(path.join(FIX, 'flat-es.md'), 'utf8'), { id: 'flat', path: 'docs/flat.md' });
  assert.equal(flat.profile.lang, 'es');
  const m = flat.profile.modules as Record<string, unknown>;
  assert.equal(m.mode, 'line');
  assert.match(String(m.line), /M\[OÓ\]DULO/);
  assert.match(String(m.stage), /ETAPA/);
  assert.deepEqual(m.declared, ['Despacho', 'Mantenimiento', 'Facturación', 'Reportes']);
  assert.ok(Array.isArray(flat.profile.strip) && flat.profile.strip.length === 1);
  assert.deepEqual(flat.profile.statements, { bullet_chars: ['●'] });
  assert.ok(flat.stats.statements > 20 && flat.stats.modules >= 8);
  assert.ok(flat.notes.some((n) => /DECLARED_EMPTY/.test(n)));
  const st = draftProfile(fs.readFileSync(path.join(FIX, 'structured-en.md'), 'utf8'), { id: 'st', path: 'docs/st.md', lang: 'en' });
  assert.deepEqual(st.profile.modules, { mode: 'heading', min_heading_level: 2, max_heading_level: 3 });
  assert.equal(st.profile.statements, undefined);
  assert.ok(!st.notes.some((n) => /^language/.test(n)), 'a language the caller gave is not guessed');
  assert.equal(specConfig({ spec: { documents: [flat.profile, { ...st.profile, id: 'st2' }] } }).problems.length, 0, 'a draft is a valid profile');
});
test('draft: no structure, an unclear language, no declared list, a bare number repeated, a flat heading', () => {
  const d = draftProfile('1\n2\n3\n4\n5\nTexto breve. Más texto.\n', { id: 'x', path: 'x.md' });
  assert.equal(d.profile.modules, undefined);
  assert.equal(d.profile.strip, undefined, 'a bare number is not a page marker');
  assert.ok(d.notes.some((n) => /not clear/.test(n)) && d.notes.some((n) => /NO_MODULES|none detected/.test(n)));
  const h = draftProfile('# Only\ntext\n## Two\nmore\n### Three\n', { id: 'x', path: 'x.md', lang: 'en' });
  assert.deepEqual(h.profile.modules, { mode: 'heading', min_heading_level: 2, max_heading_level: 3 }, 'a single level 1 heading is the title');
  const caps = draftProfile('ALFA UNO\nx\nALFA DOS\ny\nBETA 1\nBETA 2\nTexto debe ser. Texto debe ser algo.\n', { id: 'x', path: 'x.md', lang: 'es' });
  const cm = caps.profile.modules as Record<string, unknown>;
  assert.match(String(cm.line), /ALFA/);
  assert.match(String(cm.stage), /BETA/);
  const lex = draftProfile('Los módulos son:\n- A\n', { id: 'x', path: 'x.md', lang: 'es' });
  assert.equal((lex.profile.modules as Record<string, unknown> | undefined)?.declared, undefined, 'one item is not a list');
  const pm = draftProfile(`${'--- pagina 1 ---\n'.repeat(3)}Texto.\n`, { id: 'x', path: 'x.md', lang: 'es' });
  assert.deepEqual(pm.profile.strip, ['^\\-\\-\\- pagina \\d+ \\-\\-\\-$']);
  assert.ok(draftProfile('Los módulos del sistema:\n● Uno\n● Dos\n● Tres\n', { id: 'x', path: 'x.md' }).stats.modules >= 0);
});

// ---------------------------------------------------------------- the files
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'spec-store-'));
test('spec files: canonical text, atomic, empty files are not created, a bad row is refused with its line', () => {
  const dir = tmp();
  assert.deepEqual([readSpecModules(dir), readSpecDecisions(dir), readProposals(dir)], [[], [], []]);
  writeSpecModules(dir, []);
  assert.equal(fs.existsSync(path.join(dir, 'spec')), false);
  const mods: SpecModule[] = [{ id: 'smod:d.b', doc: 'd', title: 'B', level: 1, parent: '', stage: '', line: 5 }, { id: 'smod:d.a', doc: 'd', title: 'A', level: 1, parent: '', stage: 'I', line: 1, expected: true, code_module: 'mod:x' }];
  writeSpecModules(dir, mods);
  assert.deepEqual(readSpecModules(dir).map((m) => m.id), ['smod:d.a', 'smod:d.b']);
  const before = fs.readFileSync(path.join(dir, 'spec', 'modules.jsonl'), 'utf8');
  writeSpecModules(dir, readSpecModules(dir));
  assert.equal(fs.readFileSync(path.join(dir, 'spec', 'modules.jsonl'), 'utf8'), before, 'byte-stable');
  const ds: SpecDecision[] = [dec({ req: 'R2', ticket: 'T', decision: 'rejected', covers: '' }), dec({ req: 'R1', ticket: '', decision: 'waived', covers: '', why: 'n/a' })];
  writeSpecDecisions(dir, ds);
  assert.deepEqual(readSpecDecisions(dir).map((d) => d.req), ['R1', 'R2']);
  writeProposals(dir, [{ req: 'R1', ticket: 'T1', score: 0.5, signals: ['lexical'], conf: 'high', rank: 1, fp_req: 'a', fp_ticket: 'b' }]);
  assert.deepEqual(readProposals(dir).map((p) => p.ticket), ['T1']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'cache', 'spec-proposals.jsonl')).mode & 0o777, 0o600);
  for (const [file, bad] of [['spec/decisions.jsonl', '{"req":"R","ticket":"P","decision":"accepted","covers":"full","kind":"ticket"}'], ['spec/decisions.jsonl', '{"req":"R","ticket":"P","decision":"accepted","covers":"full","fp":5}'], ['spec/modules.jsonl', '{"id":"nope"}'], ['spec/modules.jsonl', '{"id":"smod:d.x","doc":1}'], ['spec/modules.jsonl', '{"id":"smod:d.x","doc":"d","title":1}'], ['spec/modules.jsonl', '{"id":"smod:d.x","doc":"d","title":"t","level":"1"}'], ['spec/modules.jsonl', '{"id":"smod:d.x","doc":"d","title":"t","level":1,"line":"x"}'], ['spec/modules.jsonl', '{"id":"smod:d.x","doc":"d","title":"t","level":1,"line":1,"stage":5}'],
    ['spec/decisions.jsonl', '{"req":"","ticket":"","decision":"waived"}'], ['spec/decisions.jsonl', '{"req":"R","ticket":5,"decision":"waived"}'], ['spec/decisions.jsonl', '{"req":"R","ticket":"","decision":"maybe"}'], ['spec/decisions.jsonl', '{"req":"R","ticket":"","decision":"waived","covers":"most"}'], ['spec/decisions.jsonl', '{"req":"R","ticket":"","decision":"waived","covers":"","by":1}'],
    ['cache/spec-proposals.jsonl', '{"req":1,"ticket":"T"}'], ['cache/spec-proposals.jsonl', '{"req":"R","ticket":"T","score":"x"}'], ['cache/spec-proposals.jsonl', '{"req":"R","ticket":"T","score":1,"conf":"sure"}'], ['cache/spec-proposals.jsonl', '{"req":"R","ticket":"T","score":1,"conf":"low","signals":"x"}']] as const) {
    fs.writeFileSync(path.join(dir, file), `${bad}\n`);
    assert.throws(() => (file.startsWith('spec/modules') ? readSpecModules(dir) : file.startsWith('spec/dec') ? readSpecDecisions(dir) : readProposals(dir)), /:1:/, bad);
  }
});
test('mergeSpecModules keeps an owner-set code module and other documents; addDecision replaces the same decision', () => {
  const old: SpecModule[] = [{ id: 'smod:d.a', doc: 'd', title: 'A', level: 1, parent: '', stage: '', line: 1, code_module: 'mod:x' }, { id: 'smod:d.gone', doc: 'd', title: 'G', level: 1, parent: '', stage: '', line: 2 }, { id: 'smod:o.a', doc: 'o', title: 'O', level: 1, parent: '', stage: '', line: 1 }];
  const merged = mergeSpecModules(old, 'd', [{ id: 'smod:d.a', doc: 'd', title: 'A2', level: 1, parent: '', stage: 'I', line: 3 }, { id: 'smod:d.new', doc: 'd', title: 'N', level: 1, parent: '', stage: '', line: 9 }]);
  assert.deepEqual(merged.map((m) => `${m.id}:${m.code_module ?? ''}:${m.title}`), ['smod:d.a:mod:x:A2', 'smod:d.new::N', 'smod:o.a::O']);
  const d1 = dec({ req: 'R', ticket: 'T', decision: 'accepted', why: 'a' });
  assert.deepEqual(addDecision([d1, dec({ req: 'R', ticket: 'T', decision: 'rejected', covers: '' })], { ...d1, why: 'b' }).map((d) => `${d.decision}:${d.why}`), ['accepted:b']);
  assert.deepEqual(addDecision([dec({ req: 'R', ticket: '', decision: 'waived', covers: '' })], dec({ req: 'R', ticket: '', decision: 'accepted', covers: 'full' })).map((d) => d.decision), ['waived', 'accepted'], 'a waiver and a complete mark have no target: both stay');
});
test('latestDecisions keeps the later row of a statement and target, so a file with duplicates reads as one decision', () => {
  const rows = [dec({ req: 'R', ticket: 'T', decision: 'accepted', at: '2026-01-01', why: 'old' }), dec({ req: 'R', ticket: 'T', decision: 'rejected', covers: '', at: '2026-02-01', why: 'new' }), dec({ req: 'R', ticket: 'T', kind: 'requirement', decision: 'accepted', why: 'bridge' }), dec({ req: 'R', ticket: 'T', decision: 'accepted', at: '2026-01-01', why: 'same day, later' })];
  assert.deepEqual(latestDecisions(rows).map((d) => d.why), ['new', 'bridge']);
});
test('stemWord strips up to the lexicon\'s passes and nothing for an unknown language', () => {
  const es = shippedLexicon('es'), en = shippedLexicon('en');
  assert.equal(stemWord('modificaciones', es), stemWord('modificar', es));
  assert.equal(stemWord('asignarse', es), stemWord('asignar', es));
  assert.equal(stemWord('modificaciones', null), 'modificaciones');
  assert.equal(buildLexicon('xx', { suffixes: ['ing', 'ed'], stem_passes: 9 }).stemPasses, 3);
  assert.equal(buildLexicon('xx', { suffixes: ['ing'] }).stemPasses, 1);
  assert.equal(stemWord('rendering', buildLexicon('xx', { suffixes: ['ing', 'er'] })), 'render');
  assert.ok(en !== null);
});
test('quotes: an exact excerpt after NFC and white-space collapse, nothing looser', () => {
  assert.equal(quotes('Los estados  del año\nse muestran', 'estados del año se'), true);
  assert.equal(quotes('Año', 'An\u0303o'), true, 'a decomposed accent is the composed one');
  assert.equal(quotes('Los estados', 'los estados'), false, 'case counts');
  assert.equal(quotes('Los estados', 'estado.'), false);
  assert.equal(quotes('Los estados', '   '), false);
});
test('the fields of a requirement are checked by the schema and by the node check', async () => {
  const { validators } = await import('../lib/schema.ts');
  const v = validators['requirements.jsonl'] as (r: Record<string, unknown>) => string | null;
  assert.equal(v({ id: 'R-1', fields: ['a', 'b'] }), null);
  assert.match(String(v({ id: 'R-1', fields: 'a' })), /fields/);
  assert.match(String(v({ id: 'R-1', fields: [1] })), /fields/);
  assert.match(String(v({ id: 'R-1', fields: Array.from({ length: 51 }, () => 'a') })), /at most 50/);
});
test('the lexicons carry the attribute-lead phrases and verb hints as data', () => {
  for (const lang of ['es', 'en']) {
    const lx = shippedLexicon(lang) as Lexicon;
    assert.ok(lx.attrLead.size > 5 && lx.verbHints.size > 5, lang);
  }
  assert.ok((shippedLexicon('es') as Lexicon).attrLead.has(['informacion', 'que', 'se', 'almacena', 'es', 'la', 'siguiente']));
  assert.ok((shippedLexicon('en') as Lexicon).attrLead.has(['must', 'include', 'the', 'following', 'fields']));
});
void STRUCT_PROFILE;

test('coverage: a fragment is counted like any statement and marked as a waive candidate; with exclude it is its own state, left out of the percentages; a waiver comes first', () => {
  const reqs = [req('A', { module: 'smod:d.m1' }), req('F', { module: 'smod:d.m1', form: 'fragment' }), req('W', { module: 'smod:d.m1', form: 'fragment' }), req('K', { module: 'smod:d.m1', form: 'fragment' })];
  const base = { reqs, links: [link('T1', 'A'), link('T1', 'K')], decisions: [dec({ req: 'W', decision: 'waived', why: 'heading' })], tickets: new Map([tk('T1')].map((t) => [t.key, t] as const)), pending: new Set(['F']) };
  const on = coverage(base), off = coverage({ ...base, excludeFragments: true });
  assert.deepEqual(off.map((r) => `${r.id} ${r.state}`), ['A covered', 'F fragment', 'W waived', 'K fragment'], 'even a fragment that has a link is left out: it is not a requirement');
  assert.deepEqual(on.map((r) => `${r.id} ${r.state}`), ['A covered', 'F pending', 'W waived', 'K covered']);
  const mods = (rows: typeof off) => byModule(rows, [{ id: 'smod:d.m1', doc: 'd', title: 'One', stage: '' }], base.tickets, new Map());
  const [a] = mods(off), [b] = mods(on);
  assert.deepEqual([a?.reqs, a?.fragment, a?.mandatory, a?.pctCovered, a?.waived], [2, 2, 2, 100, 1]);
  assert.deepEqual([b?.reqs, b?.fragment, b?.pctCovered], [4, 2, 67], 'counted, and still listed as waive candidates (the waived one is not)');
  const onlyFrag = byModule(coverage({ ...base, excludeFragments: true, reqs: [req('F', { module: 'smod:d.m9', form: 'fragment' })], links: [], decisions: [] }), [{ id: 'smod:d.m9', doc: 'd', title: 'Nine', stage: '' }], base.tickets, new Map());
  assert.deepEqual(onlyFrag.map((m) => [m.module, m.reqs, m.fragment]), [['smod:d.m9', 0, 1]], 'a module that holds only fragments is still listed');
  const parent = byModule(coverage({ ...base, excludeFragments: true, reqs: [req('F', { module: 'smod:d.m9.sub', form: 'fragment' })], links: [], decisions: [] }), [{ id: 'smod:d.m9', doc: 'd', title: 'Nine', stage: '' }, { id: 'smod:d.m9.sub', doc: 'd', title: 'Sub', stage: '' }], base.tickets, new Map());
  assert.deepEqual(parent.map((m) => m.module), ['smod:d.m9.sub'], 'the parent with nothing of its own is left out');
});
