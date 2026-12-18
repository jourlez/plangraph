// Line citations in the text of a project requirement: read from marker words that are data (lexicons and spec.link.cite), resolved to the statements
// whose lines they meet, labelled per document, and listed first by the proposer as band `cited`. Synthetic text only (Acme), in Spanish and English.
import test from 'node:test';
import assert from 'node:assert/strict';
import { specConfig } from '../lib/spec/config.ts';
import { CITE_MAX_LINES, parseCites, resolveCites, speaksAbout } from '../lib/spec/cite.ts';
import type { CiteSpec, Span } from '../lib/spec/cite.ts';
import { lexiconFor } from '../lib/spec/lexicon.ts';
import { propose } from '../lib/spec/propose.ts';
import type { PropReq, PropTicket } from '../lib/spec/propose.ts';

const spec = (over: Partial<CiteSpec> = {}): CiteSpec => ({ markers: ['l', 'linea', 'lineas', 'line', 'lines'], joiners: ['y', 'and'], to: ['a', 'to'], labels: new Map<string, string[]>([['tender', ['E']]]), docs: ['tender'], ...over });
const places = (t: string, s: CiteSpec = spec()): string[] => parseCites(t, s).map((c) => `${c.label}|${c.from}-${c.to}`);

test('markers: L12, L12-15 with any dash, línea 12, lines 12 to 15, l. 12; accents and case do not matter', () => {
  assert.deepEqual(places('Acme cobra (E L1269–1270).'), ['e|1269-1270']);
  assert.deepEqual(places('Acme cobra (E L1269-1270).'), ['e|1269-1270']);
  assert.deepEqual(places('Acme cobra (E L910).'), ['e|910-910']);
  assert.deepEqual(places('Acme cobra, línea 12.'), ['|12-12']);
  assert.deepEqual(places('Acme cobra, LÍNEAS 12 a 15.'), ['|12-15']);
  assert.deepEqual(places('Acme charges, lines 12 to 15.'), ['|12-15']);
  assert.deepEqual(places('Acme charges, line 7 and L9.'), ['|7-7', '|9-9']);
  assert.deepEqual(places('Acme, l. 12.'), ['|12-12']);
  assert.deepEqual(places('Acme, L 12.'), ['|12-12']);
});

test('what is not a citation: a bare number, a page, a word that ends in a marker, a number glued to letters, a reversed range', () => {
  assert.deepEqual(places('Acme cobra 1269 veces; página 12; p. 12; PL12; L12x; el total 5'), []);
  assert.deepEqual(places('Acme cobra (E L1269, 2 casos).'), ['e|1269-1269'], 'a bare number after a comma is not a place');
  assert.deepEqual(places('Acme L20-15'), ['|20-20'], 'a range that runs backwards is the first number alone');
  assert.deepEqual(parseCites('línea 5', spec({ markers: [] })), [], 'no marker, nothing to read');
  assert.deepEqual(places(`${'x '.repeat(30000)}L5`), [], 'the text read is capped');
});

test('lists of places: the label of the first is inherited by the ones that follow in the same group', () => {
  assert.deepEqual(places('Acme (Annex 2020, E L2195, L2246)'), ['e|2195-2195', 'e|2246-2246']);
  assert.deepEqual(places('Acme (E L644–650, L662–665; K11)'), ['e|644-650', 'e|662-665']);
  assert.deepEqual(places('Acme (E L10 y L12)'), ['e|10-10', 'e|12-12']);
  assert.deepEqual(places('Acme (E L10). Después se pide L99 en otro sitio'), ['e|10-10', '|99-99'], 'a sentence between ends the group');
  assert.deepEqual(places('Acme (Annex L5, E L7)', spec({ labels: new Map([['tender', ['E']], ['other', ['Annex']]]) })), ['annex|5-5', 'e|7-7']);
  assert.deepEqual(places('Acme (Annex 2020 L5)', spec({ labels: new Map([['other', ['Annex 2020']]]) })), ['annex 2020|5-5'], 'a label may hold several words');
  assert.deepEqual(places('Acme (Beta L5)'), ['|5-5'], 'a word that is not a label of the config is no label');
});

test('which document a citation is about: by label; with no label, the only document when no labels are named, or one that lists the empty label', () => {
  const one = spec(), many = spec({ docs: ['tender', 'annex'], labels: new Map([['tender', ['E']], ['annex', ['A', '']]]) });
  assert.equal(speaksAbout(one, 'tender', 'e'), true);
  assert.equal(speaksAbout(one, 'tender', ''), false, 'the project names labels: a citation with none is not guessed');
  const bare = spec({ labels: new Map() });
  assert.equal(speaksAbout(bare, 'tender', ''), true, 'no labels anywhere, one document: its citations carry none');
  assert.equal(speaksAbout(bare, 'tender', 'x'), false);
  assert.equal(speaksAbout(spec({ labels: new Map([['tender', []]]) }), 'tender', ''), true, 'an empty list names nothing');
  assert.equal(speaksAbout(one, 'tender', 'x'), false, 'a label nobody owns');
  assert.equal(speaksAbout(many, 'tender', ''), false, 'two documents and no label: not guessed');
  assert.equal(speaksAbout(many, 'annex', ''), true, 'it said it takes an unlabelled citation');
  assert.equal(speaksAbout(many, 'annex', 'a'), true);
  assert.equal(speaksAbout(many, 'annex', 'e'), false);
});

const SPANS: Span[] = [
  { id: 'S1', doc: 'tender', line: 10, end: 11 }, { id: 'S2', doc: 'tender', line: 12, end: 12 }, { id: 'S3', doc: 'tender', line: 13, end: 20 },
  { id: 'A1', doc: 'annex', line: 11, end: 11 },
];
const hits = (text: string, s: CiteSpec = spec(), spans: Span[] = SPANS): string[] => resolveCites([{ id: 'P', text }], spans, s).map((h) => `${h.req} ${h.kind} ${h.from}-${h.to}`);

test('resolve: a statement that holds the whole cited range is exact, one the range only meets is range, and every statement in the range gets the candidate', () => {
  assert.deepEqual(hits('Acme (E L11).'), ['S1 exact 11-11']);
  assert.deepEqual(hits('Acme (E L10-11).'), ['S1 exact 10-11']);
  assert.deepEqual(hits('Acme (E L15).'), ['S3 exact 15-15'], 'inside a long statement');
  assert.deepEqual(hits('Acme (E L11-12).'), ['S1 range 11-12', 'S2 range 11-12'], 'two statements: nothing is guessed, both are listed, both marked range');
  assert.deepEqual(hits('Acme (E L10-14).'), ['S1 range 10-14', 'S2 range 10-14', 'S3 range 10-14']);
  assert.deepEqual(hits('Acme (E L99).'), [], 'a line that holds no statement');
});

test('resolve: only the documents a citation speaks about; two citations of one target to one statement give one hit, the exact one wins; a too wide range is dropped', () => {
  const many = spec({ docs: ['tender', 'annex'], labels: new Map([['tender', ['E']], ['annex', ['A']]]) });
  assert.deepEqual(hits('Acme (A L11).', many), ['A1 exact 11-11']);
  assert.deepEqual(hits('Acme (E L11).', many), ['S1 exact 11-11']);
  assert.deepEqual(hits('Acme (L11).', many), [], 'two documents, no label');
  assert.deepEqual(hits('Acme (E L10-12, L11).'), ['S1 exact 11-11', 'S2 range 10-12']);
  assert.deepEqual(hits('Acme (E L11, L10-12).'), ['S1 exact 11-11', 'S2 range 10-12']);
  assert.deepEqual(hits(`Acme (E L1-${CITE_MAX_LINES + 1}).`), [], 'a range that wide names a section');
  assert.deepEqual(hits(`Acme (E L1-${CITE_MAX_LINES}).`).length, 3);
});

// ---- the proposer: band cited first, then the words ----
const req = (id: string, text: string): PropReq => ({ id, text, module: 'm', moduleTitle: 'M', fp: `fp-${id}`, lang: 'en' });
const target = (key: string, text: string): PropTicket => ({ key, text, epic: '', codeModule: '' });
const base = { lexicons: new Map([['en', lexiconFor('en') as NonNullable<ReturnType<typeof lexiconFor>>]]), cfg: { topK: 5, minScore: 0.05, high: 0.45, medium: 0.25, synonyms: [], moduleMatch: false, bridge: false, prior: false }, excluded: new Set<string>(), codeModules: new Map<string, string>(), neighborEpics: new Map<string, ReadonlySet<string>>() };

test('propose: a cited target heads the list whatever the words say; the others follow renumbered; the row says what it cites', () => {
  const reqs = [req('R1', 'The system must export invoices to a spreadsheet file every month.')];
  const tickets = [target('T-words', 'Export invoices to a spreadsheet file every month.'), target('T-cites', 'Parking permits expire after a year (E L11).'), target('T-wide', 'Gate opens (E L10-12).')];
  const cited = resolveCites(tickets.map((t) => ({ id: t.key, text: t.text })), [{ id: 'R1', doc: 'tender', line: 11, end: 11 }], spec());
  const rows = propose({ ...base, reqs, tickets, cited });
  const mine = rows.filter((r) => r.req === 'R1');
  assert.deepEqual(mine.map((r) => [r.rank, r.ticket, r.conf]), [[1, 'T-cites', 'cited'], [2, 'T-wide', 'cited'], [3, 'T-words', mine[2]?.conf]]);
  assert.deepEqual(mine[0]?.signals, ['cites L11', 'exact']);
  assert.deepEqual(mine[0]?.cite, { from: 11, to: 11, kind: 'exact' });
  assert.deepEqual(mine[1]?.signals, ['cites L10-12', 'range']);
  assert.equal(mine[0]?.score, 0, 'no word in common: the score is zero, the band is the evidence');
  assert.equal(mine[2]?.cite, undefined);
  assert.notEqual(mine[2]?.conf, 'cited');
});

test('propose: a cited target the words also found keeps its lexical score and says so; an excluded pair or a statement not asked for is left out; no citations changes nothing', () => {
  const reqs = [req('R1', 'The system must export invoices to a spreadsheet file every month.')];
  const tickets = [target('T1', 'Export invoices to a spreadsheet file every month (E L11).')];
  const cited = resolveCites([{ id: 'T1', text: tickets[0]?.text ?? '' }], [{ id: 'R1', doc: 'tender', line: 11, end: 11 }, { id: 'R9', doc: 'tender', line: 11, end: 11 }], spec());
  const [row] = propose({ ...base, reqs, tickets, cited });
  assert.deepEqual([row?.conf, (row?.score ?? 0) > 0, row?.signals], ['cited', true, ['cites L11', 'exact', 'lexical']]);
  assert.equal(propose({ ...base, reqs, tickets, cited }).length, 1, 'R9 was not asked for');
  assert.deepEqual(propose({ ...base, reqs, tickets, cited, excluded: new Set(['R1\u0000T1']) }), []);
  const plain = propose({ ...base, reqs, tickets });
  assert.equal(plain[0]?.conf === 'cited', false);
  assert.deepEqual(propose({ ...base, reqs, tickets, cited: [] }), plain);
});

test('config: spec.link.cite takes words and labels, can be switched off, and reports what it refuses without echoing it', () => {
  const ok = specConfig({ spec: { link: { cite: { markers: ['ln', 'zeile'], joiners: ['und'], to: ['bis'], labels: { tender: ['E', 'Annex 2020'] } } } } });
  assert.deepEqual([ok.link.cite.on, ok.link.cite.markers, ok.link.cite.joiners, ok.link.cite.to, ok.link.cite.labels, ok.problems], [true, ['ln', 'zeile'], ['und'], ['bis'], { tender: ['E', 'Annex 2020'] }, []]);
  assert.equal(specConfig({ spec: { link: { cite: false } } }).link.cite.on, false);
  assert.equal(specConfig({ spec: { link: { cite: { on: false } } } }).link.cite.on, false);
  const bad = specConfig({ spec: { link: { cite: { markers: ['l.', 5], joiners: 'x', to: ['a b'], labels: { 'Bad Id': ['E'], ok: ['x'.repeat(41)], also: 'E' } } } } });
  for (const want of ['BAD_CONFIG spec.link.cite.markers', 'BAD_CONFIG spec.link.cite.joiners', 'BAD_CONFIG spec.link.cite.to', 'BAD_CONFIG spec.link.cite.labels']) assert.ok(bad.problems.includes(want), want);
  assert.deepEqual(bad.link.cite.labels, {});
  assert.ok(specConfig({ spec: { link: { cite: 'yes' } } }).problems.includes('BAD_CONFIG spec.link.cite'));
  assert.ok(specConfig({ spec: { link: { cite: { labels: 'E' } } } }).problems.includes('BAD_CONFIG spec.link.cite.labels'));
});

test('the shipped lexicons hold the marker data: Spanish and English markers, joiners and the word for to', () => {
  const es = lexiconFor('es'), en = lexiconFor('en');
  assert.ok(es?.citeMarkers.includes('linea') && es.citeMarkers.includes('l') && es.citeJoiners.includes('y') && es.citeTo.includes('a'));
  assert.ok(en?.citeMarkers.includes('line') && en.citeMarkers.includes('l') && en.citeJoiners.includes('and') && en.citeTo.includes('to'));
  const own = lexiconFor('es', { es: { cite_markers: ['Línea', '9x', 7] } });
  assert.deepEqual(own?.citeMarkers, ['linea'], 'a config list replaces the shipped one; anything that is not a word is dropped');
});
