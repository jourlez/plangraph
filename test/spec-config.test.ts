// The `spec` section of config.json: every bad entry is skipped and named by position, never by value; every pattern passes regexSafe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { specConfig, PATTERN_MAX } from '../lib/spec/config.ts';

const doc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ id: 'main', path: 'docs/spec.md', ...over });
const cfg = (documents: unknown, more: Record<string, unknown> = {}) => specConfig({ spec: { documents, ...more } });

test('no spec section, a section that is not an object, a missing list: empty configuration', () => {
  assert.deepEqual(specConfig({}).documents, []);
  assert.deepEqual(specConfig(null).problems, []);
  assert.deepEqual(specConfig({ spec: 5 }).problems, ['BAD_CONFIG spec']);
  assert.deepEqual(specConfig({ spec: { documents: 'x' } }).problems, ['BAD_CONFIG spec.documents']);
  assert.deepEqual(specConfig({ spec: [] }).problems, ['BAD_CONFIG spec']);
});

test('a minimal profile gets the defaults; a full one is read', () => {
  const c = cfg([doc()]);
  assert.deepEqual(c.problems, []);
  const p = c.documents[0];
  assert.equal(p?.lang, 'en');
  assert.equal(p?.modules.mode, 'heading');
  assert.equal(p?.modules.maxLevel, 2);
  assert.equal(p?.statements.splitOn, 'sentence');
  assert.ok(p?.statements.bullets.includes('●'));
  const full = cfg([doc({ lang: 'es', strip: ['^x$'], id_pattern: '^[A-Z]{2}-\\d+$',
    modules: { mode: 'line', line: '^MOD', levels: [{ match: '^MOD', level: 1 }], stage: '^ETAPA\\s+(\\d+)$', min_heading_level: 2, max_heading_level: 4, caps: true, declared: ['A', 'B'] },
    statements: { modals: { mandatory: ['debe'], optional: ['podra'] }, lead_in: '^Alcances', bullet_chars: ['*'], split_on: 'block', ignore_actor: '^El oferente', optional: ['deseable'] } })]);
  assert.deepEqual(full.problems, []);
  const f = full.documents[0] as NonNullable<(typeof full.documents)[number]>;
  assert.equal(f.modules.maxLevel, 4);
  assert.deepEqual(f.statements.mandatory, ['debe']);
  assert.equal(f.statements.splitOn, 'block');
  assert.equal(f.statements.id.test('AB-12'), true);
  assert.equal(f.modules.mode, 'line');
});

test('mode is inferred from the module patterns, and refused when unknown', () => {
  assert.equal(cfg([doc({ modules: { line: '^M' } })]).documents[0]?.modules.mode, 'line');
  assert.equal(cfg([doc({ modules: { levels: [{ match: '^M', level: 1 }] } })]).documents[0]?.modules.mode, 'line');
  const bad = cfg([doc({ modules: { mode: 'tree' } })]);
  assert.deepEqual(bad.problems, ['BAD_CONFIG spec.documents[0].modules.mode']);
  assert.equal(bad.documents.length, 0);
});

test('bad entries are named by position and skipped; values are never echoed', () => {
  const secret = 'SECRET-TEXT-IN-CONFIG';
  const c = cfg([5, doc({ id: 'Bad Id' }), doc({ path: '' }), doc({ lang: 'english' }), doc({ lang: 7 }), doc({ id: 'ok', strip: [secret, '(a+)+$', 'a'.repeat(PATTERN_MAX + 1), '['] }), doc({ id: 'ok' }),
    doc({ id: 'two', modules: 'x', statements: 'y' }), doc({ id: 'three', modules: { declared: 5, levels: 'x', min_heading_level: 9, stage: '(a*)*', line: 3 }, statements: { bullet_chars: 5, modals: 'z', split_on: 'tree', lead_in: 4, optional: 'q', ignore_actor: '(x+)+y' }, id_pattern: '(b+)+c' }),
    doc({ id: 'four', modules: { levels: [5, { match: '^x', level: 9 }, { match: '(a+)+', level: 1 }, { match: '^y', level: 2 }] }, statements: { modals: { mandatory: 5 } } }), doc({ id: 'five', modules: { levels: Array.from({ length: 11 }, () => ({ match: '^x', level: 1 })) } })]);
  const text = c.problems.join('\n');
  assert.ok(!text.includes(secret));
  for (const want of ['BAD_CONFIG spec.documents[0]', 'BAD_CONFIG spec.documents[1].id', 'BAD_CONFIG spec.documents[2].path', 'BAD_CONFIG spec.documents[3].lang', 'BAD_CONFIG spec.documents[4].lang', 'BAD_PATTERN spec.documents[5].strip[0]' /* the secret text is a valid pattern: not here */]) {
    if (want.endsWith('strip[0]')) continue;
    assert.ok(text.includes(want), want);
  }
  for (const want of ['BAD_PATTERN spec.documents[5].strip[1]', 'BAD_PATTERN spec.documents[5].strip[2]', 'BAD_PATTERN spec.documents[5].strip[3]', 'BAD_CONFIG spec.documents[6].id repeats an earlier id', 'BAD_CONFIG spec.documents[7].modules', 'BAD_CONFIG spec.documents[7].statements',
    'BAD_CONFIG spec.documents[8].modules.declared', 'BAD_CONFIG spec.documents[8].modules.levels', 'BAD_CONFIG spec.documents[8].modules.min_heading_level', 'BAD_PATTERN spec.documents[8].modules.stage', 'BAD_PATTERN spec.documents[8].modules.line', 'BAD_CONFIG spec.documents[8].statements.bullet_chars',
    'BAD_CONFIG spec.documents[8].statements.modals', 'BAD_CONFIG spec.documents[8].statements.split_on', 'BAD_PATTERN spec.documents[8].statements.lead_in', 'BAD_CONFIG spec.documents[8].statements.optional', 'BAD_PATTERN spec.documents[8].statements.ignore_actor', 'BAD_PATTERN spec.documents[8].id_pattern',
    'BAD_CONFIG spec.documents[9].modules.levels[0]', 'BAD_CONFIG spec.documents[9].modules.levels[1]', 'BAD_PATTERN spec.documents[9].modules.levels[2]', 'BAD_CONFIG spec.documents[9].statements.modals.mandatory', 'BAD_CONFIG spec.documents[10].modules.levels']) assert.ok(text.includes(want), want);
  assert.deepEqual(c.documents.map((d) => d.id), ['ok', 'two', 'three', 'four', 'five']);
  const four = c.documents.find((d) => d.id === 'four');
  assert.equal(four?.modules.levels.length, 1, 'only the valid level survives');
});

test('at most 20 documents', () => {
  const c = cfg(Array.from({ length: 22 }, (_, i) => doc({ id: `d${i}` })));
  assert.equal(c.documents.length, 20);
  assert.ok(c.problems.some((p) => p.includes('over 20')));
});

test('lexicons.extra, stages and link settings', () => {
  const c = specConfig({ spec: {
    lexicons: { extra: { fr: { mandatory: ['doit'] }, ENG: {}, de: 'x' } },
    stages: [{ id: 'I', deadline: '2027-01-31' }, { id: 'II', doc: 'main', deadline: '2027-06-30' }, { id: 'bad id', deadline: '2027-01-31' }, { id: 'III', deadline: '2027-02-30' }, { id: 'IV', deadline: 'soon' }, { id: 'V', doc: 'Bad Doc', deadline: '2027-01-01' }, 7],
    link: { top_k: 3, min_score: 0.2, bands: { high: 0.6, medium: 0.3 }, synonyms: [['cobro', 'billing'], ['solo'], 'x'], module_match: false } } });
  assert.deepEqual(Object.keys(c.extraLex), ['fr']);
  assert.deepEqual(c.stages, [{ id: 'I', doc: null, deadline: '2027-01-31' }, { id: 'II', doc: 'main', deadline: '2027-06-30' }]);
  assert.deepEqual(c.link, { topK: 3, bridgeK: 15, minScore: 0.2, bridgeMin: 0.08, high: 0.6, medium: 0.3, synonyms: [['cobro', 'billing']], moduleMatch: false, bridge: true, prior: true, history: true, cite: { on: true, markers: [], joiners: [], to: [], labels: {} } });
  for (const want of ['BAD_CONFIG spec.lexicons.extra', 'BAD_CONFIG spec.stages[2]', 'BAD_CONFIG spec.stages[3]', 'BAD_CONFIG spec.stages[4]', 'BAD_CONFIG spec.stages[5]', 'BAD_CONFIG spec.stages[6]', 'BAD_CONFIG spec.link.synonyms']) assert.ok(c.problems.includes(want), want);
  const bad = specConfig({ spec: { stages: 'x', link: { top_k: 99, min_score: 5, bands: { high: 0.2, medium: 0.4 }, synonyms: 'x' } } });
  for (const want of ['BAD_CONFIG spec.stages', 'BAD_CONFIG spec.link.top_k', 'BAD_CONFIG spec.link.min_score', 'BAD_CONFIG spec.link.bands', 'BAD_CONFIG spec.link.synonyms']) assert.ok(bad.problems.includes(want), want);
  assert.equal(bad.link.high, 0.45);
  const wide = specConfig({ spec: { link: { bridge_top_k: 12, bridge_min_score: 0.04 } } });
  assert.deepEqual([wide.link.bridgeK, wide.link.bridgeMin, wide.problems], [12, 0.04, []]);
  const badBridge = specConfig({ spec: { link: { bridge_top_k: 99, bridge_min_score: 0.5 } } });
  for (const want of ['BAD_CONFIG spec.link.bridge_top_k', 'BAD_CONFIG spec.link.bridge_min_score']) assert.ok(badBridge.problems.includes(want), want);
  assert.deepEqual([badBridge.link.bridgeK, badBridge.link.bridgeMin], [15, 0.15], 'a bridge floor above the ticket floor is lowered to it');
  const inverted = specConfig({ spec: { link: { min_score: 0.3 } } });
  assert.ok(inverted.problems.includes('BAD_CONFIG spec.link.bands'), 'min_score above the medium band');
  assert.equal(specConfig({ spec: { link: { bands: { high: 'x' } } } }).problems[0], 'BAD_CONFIG spec.link.bands.high');
});
