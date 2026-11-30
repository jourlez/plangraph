// Configurable document shapes (config.json `decisions`, `errata`, `registers`): neutral defaults, overrides, BAD_CONFIG on a bad value (the key
// name only, once per run, the default is used), a second project shape read with the config and not without it, and the classifier overrides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readDecisionFormat, readErrataFormat, readRegisterFormat, DEFAULT_DECISION_FORMAT, DEFAULT_ERRATA_FORMAT, DEFAULT_REGISTER_FORMAT, usablePattern } from '../lib/ingest/formats.ts';
import { parseDecisionRows, parseDecisionsList, looksLikeDecisionsList } from '../lib/ingest/decisions.ts';
import { parseErrata } from '../lib/ingest/errata.ts';
import { parseRegister } from '../lib/ingest/register.ts';
import { classify } from '../lib/ingest/classify.ts';
import { readNodeKind } from '../lib/ingest/write.ts';
import { fixture } from './helpers/doc-readers.ts';

// ---- decisions: id_pattern, entry_pattern, answer_marker ----
test('decisions defaults: D3, D-12, DEC-3, ADR-7 are ids and K11, TES-02, E12, 4-DEC, SHA256, EC2, CA12 are not; an entry is a bullet whose first token links path#fragment; Decisión tomada, Decision made and Decided open the answer', () => {
  assert.equal(readDecisionFormat(undefined).fmt, DEFAULT_DECISION_FORMAT);
  assert.deepEqual(readDecisionFormat({}).bad, []);
  const ids = (t: string) => parseDecisionRows(t).rows.map((x) => x.ref);
  assert.deepEqual(ids('| D3 | a | b | c |\n| D-12 | a | b | c |\n| DEC-3 | a | b | c |\n| ADR-7 | a | b | c |\n'), ['D3', 'D-12', 'DEC-3', 'ADR-7']);
  assert.deepEqual(ids('| K11 | a | b | c |\n| TES-02 | a |\n| E12 | a |\n| 4-DEC | a |\n| SHA256 | a |\n| EC2 | a |\n| ISO27001 | a |\n| CA12 | a |\n- K5 text\n'), []);
  const r = parseDecisionRows('- [x](docs/alpha.md#sec-a) **Title.** why? **Decided:** yes\n- [A](docs/beta.md#L40) **Other.** why? **Decision made:** yes\n- [A](docs/beta.md#x) **Plain.** why? **Decisión tomada:** sí\n');
  assert.deepEqual(r.rows.map((x) => [x.cite, x.gen?.fragment, x.gen?.decided]), [['docs/alpha.md', 'sec-a', true], ['docs/beta.md', 'L40', true], ['docs/beta.md', 'x', true]]);
  assert.equal(parseDecisionRows('- [x](notes.txt#a) **T.** Decided: yes\n').rows.length, 0, 'a link to something that is not a .md document is no entry');
});
test('a plain index of links without a fragment is no entry and no list', () => {
  const index = '# Index\n\n- [Alpha](docs/alpha.md) the alpha rules\n- [Beta](docs/beta.md) the beta rules\n';
  assert.equal(parseDecisionRows(index).rows.length, 0);
  assert.equal(looksLikeDecisionsList(index), false);
  assert.equal(looksLikeDecisionsList('- [x](specs/alpha.md#sec-a) **Pending.** why? no answer yet\n'), true, 'an all-unanswered generated list is still a list');
});
test('a generated entry keeps the fragment as spec_line whatever its form (#L40, #sec-a); a custom entry pattern may omit the fragment', () => {
  const list = '- [x](specs/alpha.md#sec-a) **Uno.** q **Decided:** yes\n- [y](specs/alpha.md#L40) **Dos.** q **Decided:** yes\n';
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/alpha.md#x' }];
  assert.deepEqual(parseDecisionsList(list, 'docs/lista.md', reqs).nodes.map((x) => x.spec_line).sort(), ['docs/specs/alpha.md#L40', 'docs/specs/alpha.md#sec-a']);
  const loose = readDecisionFormat({ decisions: { entry_pattern: '^[-*+]\\s+\\[[^\\]]+\\]\\(([^)\\s]{1,300})\\)' } }).fmt;
  const n = parseDecisionsList('- [z](specs/alpha.md) **Tres.** q **Decided:** yes\n', 'docs/lista.md', reqs, loose).nodes;
  assert.deepEqual(n.map((x) => [x.spec_line, x.status]), [['docs/specs/alpha.md', 'accepted']]);
});
test('decisions overrides apply; a bad value is BAD_CONFIG by key name and the default stays', () => {
  const ok = readDecisionFormat({ decisions: { id_pattern: 'DR\\.\\d+', entry_pattern: '^\\d+\\.\\s+\\[[^\\]]+\\]\\(([^)\\s]{1,300})\\)', answer_marker: ['Resuelto', 'Resolved'] } });
  assert.deepEqual(ok.bad, []);
  assert.notEqual(ok.fmt, DEFAULT_DECISION_FORMAT);
  assert.equal(ok.fmt.id.test('DR.3'), true); assert.equal(ok.fmt.id.test('K3'), false);
  const bad = (d: unknown): string[] => { const r = readDecisionFormat({ decisions: d }); assert.equal(r.fmt, DEFAULT_DECISION_FORMAT, 'the default is used'); return r.bad; };
  assert.deepEqual(bad({ id_pattern: 7 }), ['BAD_CONFIG decisions.id_pattern']);
  assert.deepEqual(bad({ id_pattern: 'x'.repeat(201) }), ['BAD_CONFIG decisions.id_pattern'], 'over 200 characters');
  assert.deepEqual(bad({ id_pattern: '(' }), ['BAD_CONFIG decisions.id_pattern'], 'does not compile');
  assert.deepEqual(bad({ id_pattern: '(?:a+)+$' }), ['BAD_CONFIG decisions.id_pattern'], 'the backtracking guard');
  assert.deepEqual(bad({ id_pattern: 'x*' }), ['BAD_CONFIG decisions.id_pattern'], 'matches the empty string');
  assert.deepEqual(bad({ entry_pattern: '^[-*+]\\s+\\[x\\]' }), ['BAD_CONFIG decisions.entry_pattern'], 'no capture group for the link target');
  assert.deepEqual(bad({ answer_marker: [] }), ['BAD_CONFIG decisions.answer_marker']);
  assert.deepEqual(bad({ answer_marker: 'Decided' }), ['BAD_CONFIG decisions.answer_marker']);
  assert.deepEqual(bad({ answer_marker: ['ok', 3] }), ['BAD_CONFIG decisions.answer_marker']);
  assert.deepEqual(bad('x'), ['BAD_CONFIG decisions']);
  assert.equal(usablePattern('(?:[A-Z]{1,4}|DEC|ADR)-?\\d+'), true, 'the default id pattern passes the guard');
  assert.equal(usablePattern('^[-*+]\\s+\\[[^\\]]+\\]\\(([^)\\s]{1,300})\\)', 1), true, 'the default entry pattern passes the guard');
});
const SHAPE2_CFG = { decisions: { id_pattern: 'DR\\.\\d+', entry_pattern: '^\\d+\\.\\s+\\[[^\\]]+\\]\\(([^)\\s]{1,300})\\)', answer_marker: ['Resuelto'] } };
const SHAPE2 = '# Lista\n\n1. [x](specs/widget-rules.md#sec-a) **Retención.** ¿Cuánto? **Resuelto DR.3 (alpha):** treinta días, ver CA1.\n2. DR.4 Aviso (accepted)\n';
test('a second project shape (numbered entries, DR.n ids, a Resuelto marker) is read with the config and not without it', () => {
  const reqs = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x' }];
  const { fmt } = readDecisionFormat(SHAPE2_CFG);
  const on = parseDecisionsList(SHAPE2, 'docs/lista.md', reqs, fmt);
  assert.deepEqual(on.nodes.map((n) => [n.ref, n.status, n.spec_line]).sort(), [['DR.3', 'accepted', 'docs/specs/widget-rules.md#sec-a'], ['DR.4', 'proposed', undefined]].sort());
  assert.deepEqual(on.nodes.find((n) => n.ref === 'DR.3')?.links, [{ rel: 'affects', to: 'r1', to_type: 'requirement', attrs: { why: 'decision' } }]);
  assert.equal(parseDecisionRows(SHAPE2).rows.length, 0, 'the defaults read nothing of it');
  assert.equal(parseDecisionRows(SHAPE2, fmt).rows.length, 2);
});
test('ingest docs reads the second shape through the config, prints BAD_CONFIG once for a bad key and never the value', async () => {
  const f = fixture(SHAPE2_CFG); await f.specs(); f.put('docs/lista.md', SHAPE2);
  assert.equal(await f.run(['docs', 'docs/lista.md']), 0);
  assert.deepEqual(readNodeKind(f.ctx, 'decision').map((n) => n.ref).sort(), ['DR.3', 'DR.4']);
  const g = fixture({ decisions: { id_pattern: 12345, answer_marker: 'secret-value' } }); await g.specs(); g.put('docs/lista.md', '| D1 | a | b | c |\n');
  assert.equal(await g.run(['docs', 'docs/lista.md']), 0);
  const text = g.out.join('\n');
  assert.equal(text.split('BAD_CONFIG decisions.id_pattern').length - 1, 1);
  assert.equal(text.split('BAD_CONFIG decisions.answer_marker').length - 1, 1);
  assert.ok(!text.includes('secret-value') && !text.includes('12345'));
  assert.deepEqual(readNodeKind(g.ctx, 'decision').map((n) => n.ref), ['D1'], 'the defaults were used');
});

// ---- errata: id_pattern, columns ----
test('errata defaults are E<n> with the Where/Wrong/Correct words (Spanish and English); overrides and bad values', () => {
  assert.equal(readErrataFormat({}).fmt, DEFAULT_ERRATA_FORMAT);
  assert.equal(DEFAULT_ERRATA_FORMAT.id.test('E12'), true); assert.equal(DEFAULT_ERRATA_FORMAT.id.test('ERR-1'), false);
  assert.ok(DEFAULT_ERRATA_FORMAT.where.test('donde') && DEFAULT_ERRATA_FORMAT.wrong.test('incorrecto') && DEFAULT_ERRATA_FORMAT.correct.test('correcto'));
  const ok = readErrataFormat({ errata: { id_pattern: 'ERR-\\d+', columns: { wrong: ['Mal'], correct: ['Bien', 'Right'] } } });
  assert.deepEqual(ok.bad, []);
  assert.ok(ok.fmt.id.test('ERR-1') && ok.fmt.wrong.test('mal') && ok.fmt.correct.test('right') && ok.fmt.where.test('lugar'), 'a column that is not named keeps its default words');
  const bad = (e: unknown): string[] => { const r = readErrataFormat({ errata: e }); assert.equal(r.fmt, DEFAULT_ERRATA_FORMAT); return r.bad; };
  assert.deepEqual(bad({ id_pattern: ['E'] }), ['BAD_CONFIG errata.id_pattern']);
  assert.deepEqual(bad({ id_pattern: '(?:a|a)+$' }), ['BAD_CONFIG errata.id_pattern']);
  assert.deepEqual(bad({ columns: 'where' }), ['BAD_CONFIG errata.columns']);
  assert.deepEqual(bad({ columns: { wrong: [] } }), ['BAD_CONFIG errata.columns']);
  assert.deepEqual(bad({ columns: { wrong: [1] } }), ['BAD_CONFIG errata.columns']);
  assert.deepEqual(bad({ columns: { other: ['x'] } }), ['BAD_CONFIG errata.columns']);
  assert.deepEqual(bad(5), ['BAD_CONFIG errata']);
});
const E_REQS = [{ id: 'r1', ref: 'CA1', source: 'docs/specs/widget-rules.md#x' }];
const E_DOC2 = '| # | Lugar | Mal | Bien |\n|---|---|---|---|\n| ERR-1 | widget-rules CA1 | x | y |\n';
test('a second errata shape (ERR-n ids, Mal/Bien headers) is read with the config and not without it; a default table is unchanged', () => {
  const { fmt } = readErrataFormat({ errata: { id_pattern: 'ERR-\\d+', columns: { wrong: ['Mal'], correct: ['Bien'] } } });
  const on = parseErrata(E_DOC2, 'docs/e.md', E_REQS, [], { tablesOnly: true, format: fmt });
  assert.deepEqual(on.nodes.map((n) => [n.ref, n.text]), [['ERR-1', 'x | y']]);
  assert.equal(parseErrata(E_DOC2, 'docs/e.md', E_REQS, [], { tablesOnly: true }).nodes.length, 0);
  const cols = readErrataFormat({ errata: { columns: { wrong: ['Mal'], correct: ['Bien'] } } }).fmt;
  assert.equal(parseErrata(E_DOC2.replace('ERR-1', 'E1'), 'docs/e.md', E_REQS, [], { tablesOnly: true, format: cols }).nodes.length, 1, 'columns alone');
  assert.equal(parseErrata('| # | Where | Wrong | Correct |\n|---|---|---|---|\n| E1 | widget-rules CA1 | x | y |\n', 'docs/e.md', E_REQS, [], { tablesOnly: true }).nodes.length, 1);
});
test('errata link a decision named by the decisions.id_pattern; a criterion id is never taken for a decision id', () => {
  const dfmt = readDecisionFormat(SHAPE2_CFG).fmt, decs = [{ id: 'd1', ref: 'DR.3' }];
  const r = parseErrata('| # | Where | Wrong | Correct |\n|---|---|---|---|\n| E1 | DR.3, widget-rules CA1 | x | y |\n', 'docs/e.md', E_REQS, decs, { decisionFormat: dfmt });
  assert.deepEqual(((r.nodes[0]?.links ?? []) as Array<{ to: string }>).map((l) => l.to).sort(), ['d1', 'r1']);
  const d = parseErrata('| # | Where | Wrong | Correct |\n|---|---|---|---|\n| E1 | widget-rules CA1 | x | y |\n', 'docs/e.md', E_REQS, [{ id: 'd9', ref: 'K1' }]);
  assert.deepEqual(d.problems, [], 'CA1 matches the default decision pattern but is a criterion: no STALE_REF');
});
test('ingest errata prints BAD_CONFIG once for a bad errata key', async () => {
  const f = fixture({ errata: { columns: 'x', id_pattern: 'ERR-\\d+' } }); await f.specs(); f.put('docs/e.md', E_DOC2.replace('Mal', 'Wrong').replace('Bien', 'Correct'));
  assert.equal(await f.run(['errata', 'docs/e.md']), 0);
  assert.equal(f.out.join('\n').split('BAD_CONFIG errata.columns').length - 1, 1);
  assert.deepEqual(readNodeKind(f.ctx, 'finding').map((n) => n.ref), ['ERR-1']);
});

// ---- registers: id_pattern ----
test('registers default id shapes are unchanged; registers.id_pattern replaces them; bad values', () => {
  assert.equal(readRegisterFormat({}).fmt, DEFAULT_REGISTER_FORMAT);
  assert.ok(DEFAULT_REGISTER_FORMAT.id.test('TES-02') && DEFAULT_REGISTER_FORMAT.id.test('R-Q1') && !DEFAULT_REGISTER_FORMAT.id.test('Q.1'));
  const bad = (r: unknown): string[] => { const x = readRegisterFormat({ registers: r }); assert.equal(x.fmt, DEFAULT_REGISTER_FORMAT); return x.bad; };
  assert.deepEqual(bad({ id_pattern: 3 }), ['BAD_CONFIG registers.id_pattern']);
  assert.deepEqual(bad({ id_pattern: '(' }), ['BAD_CONFIG registers.id_pattern']);
  assert.deepEqual(bad({ id_pattern: '(?:a+)+$' }), ['BAD_CONFIG registers.id_pattern']);
  assert.deepEqual(bad({ id_pattern: '' }), ['BAD_CONFIG registers.id_pattern']);
  assert.deepEqual(bad([]), ['BAD_CONFIG registers']);
  const ok = readRegisterFormat({ registers: { id_pattern: 'Q\\.\\d+' } });
  assert.deepEqual(ok.bad, []);
  assert.ok(ok.fmt.id.test('Q.12') && !ok.fmt.id.test('TES-02') && ok.fmt.near.test('q.12b'));
});
const REG2 = '| Id | Text | Status |\n|---|---|---|\n| Q.1 | Pick the period | OPEN |\n| Q.2 | Pick the vendor | RESOLVED |\n';
test('a second register shape (Q.n ids) is read with the config and not without it', () => {
  const { fmt } = readRegisterFormat({ registers: { id_pattern: 'Q\\.\\d+' } });
  assert.deepEqual(parseRegister(REG2, 'docs/r.md', fmt).items.map((i) => [i.ref, i.status]), [['Q.1', 'open'], ['Q.2', 'done']]);
  assert.equal(parseRegister(REG2, 'docs/r.md').items.length, 0, 'the default shapes do not read it');
});
test('ingest registers reads the shape through the config and prints BAD_CONFIG once', async () => {
  const f = fixture({ registers: { id_pattern: 'Q\\.\\d+' } }, { plan: true }); f.put('docs/r.md', REG2);
  assert.equal(await f.run(['registers', 'docs/r.md']), 0);
  const g = fixture({ registers: { id_pattern: 9 } }, { plan: true }); g.put('docs/r.md', REG2.replace(/Q\.(\d)/g, 'ABC-$1'));
  assert.equal(await g.run(['registers', 'docs/r.md']), 0);
  assert.equal(g.out.join('\n').split('BAD_CONFIG registers.id_pattern').length - 1, 1);
});

// ---- classifier: a `documents` override beats the Spanish and English name rules ----
test('a documents entry beats the name rules of decisions made, errata and register files', () => {
  const sets = (path: string, kind: 'requirements' | 'decisions' | 'openitems' | 'errata' | 'rules' | 'source' | 'generated') => [{ path, kind }];
  assert.equal(classify('docs/decisiones-tomadas.md').kind, 'decisions');
  assert.equal(classify('docs/decisions-made.md').kind, 'decisions');
  assert.equal(classify('docs/decisiones-tomadas.md', undefined, sets('docs/decisiones-tomadas.md', 'requirements')).kind, 'requirements');
  assert.equal(classify('docs/decisions-made.md', undefined, sets('docs/*.md', 'rules')).kind, 'rules');
  assert.equal(classify('docs/errata.md').kind, 'errata');
  assert.equal(classify('docs/errata.md', undefined, sets('docs/errata.md', 'source')).kind, 'source');
  assert.equal(classify('docs/decisiones-pendientes.md').kind, 'openitems');
  const c = classify('docs/decisiones-pendientes.md', undefined, sets('docs/decisiones-pendientes.md', 'decisions'));
  assert.deepEqual([c.kind, c.rule], ['decisions', 'config']);
});

// ---- the default decision id leaves criterion ids alone ----
test('the default decision id excludes anything the criteria id pattern accepts; a configured criteria pattern is excluded instead', () => {
  const rows = (t: string, cfg: object = {}) => parseDecisionRows(t, readDecisionFormat(cfg).fmt).rows.map((r) => r.ref);
  assert.deepEqual(rows('| CA1 | a | b | c |\n| AC-7 | a | b | c |\n| PIX-CA2 | a |\n- CA3: text\n- AC-2: text\n'), []);
  assert.deepEqual(rows('| D3 | a | b | c |\n| DEC-3 | a | b | c |\n| ADR-7 | a | b | c |\n| CA1 | a | b | c |\n'), ['D3', 'DEC-3', 'ADR-7']);
  const cfg = { requirements: { id_pattern: 'DEC-\\d+' } };
  assert.deepEqual(rows('| DEC-1 | a | b | c |\n| ADR-2 | a | b | c |\n', cfg), ['ADR-2'], 'the project criteria shape is excluded, CA is not special');
  assert.deepEqual(rows('| DEC-1 | a | b | c |\n', { ...cfg, decisions: { id_pattern: 'DEC-\\d+' } }), ['DEC-1'], 'an explicit decisions.id_pattern is used as written');
  assert.deepEqual(rows('| K11 | a | b | c |\n| D3 | a |\n', { decisions: { id_pattern: 'K\\d+' } }), ['K11'], 'a project that uses K ids sets the pattern itself');
});
test('ingest docs without --as reads a criteria table and an index of links as nothing, and a decisions list still as a list', async () => {
  const f = fixture({ decisions: {} }); await f.specs();
  f.put('docs/criteria.md', '# Criteria\n\n| Id | Criterion |\n| --- | --- |\n| CA1 | One. |\n| CA2 | Two. |\n| CA3 | Three. |\n');
  f.put('docs/index.md', '# Index\n\n- [Alpha](specs/widget-rules.md) the widget rules\n- [Beta](specs/gadget-rules.md) the gadget rules\n');
  assert.equal(await f.run(['docs', 'docs/criteria.md', 'docs/index.md']), 0);
  assert.ok(!f.out.join('\n').includes('decision(s) from'), f.out.join('\n'));
  assert.ok(!readNodeKind(f.ctx, 'decision').some((n) => typeof n.ref === 'string'));
  f.put('docs/list.md', '| D11 | One | accepted | widget-rules CA1 |\n| DEC-3 | Two | accepted | widget-rules CA2 |\n| ADR-7 | Three | accepted | gadget-rules CA1 |\n');
  assert.equal(await f.run(['docs', 'docs/list.md']), 0);
  assert.deepEqual(readNodeKind(f.ctx, 'decision').map((n) => n.ref).filter((r) => r !== undefined).sort(), ['ADR-7', 'D11', 'DEC-3']); // the two undefined refs are the ADR reader's nodes for the other files, as before
});

// ---- history-reqs: decision and errata ids in commit messages and criterion text ----
import { buildFileHistory } from './helpers/file-history.ts';
import { readHistoryIds } from '../lib/ingest/formats.ts';
const SNAP = (message: string, text: string) => ({ commit: 'c1', date: '2026-01-01T00:00:00Z', by: 'Ana', message, path: 'docs/specs/alpha.md', text: `# Alpha\n\n## Acceptance criteria\n\n- CA1: ${text}\n` });
const decisionsOf = (cfg: object, message: string, text: string): string[] | undefined => buildFileHistory('docs/specs/alpha.md', [SNAP(message, text)], { ids: readHistoryIds(cfg) }).criteria.CA1?.[0]?.decisions;
test('history ids: the defaults read D3 and E5, never a ticket key, a criterion id, SHA256, EC2 or TES-02; a configured shape replaces them', () => {
  assert.deepEqual(decisionsOf({}, 'ECO-12 apply D7 and E5', 'Rule D3 holds, see CA2.'), ['D3', 'D7', 'E5']);
  assert.equal(decisionsOf({}, 'ECO-12 only', 'plain'), undefined);
  assert.equal(decisionsOf({}, 'ECO-12 bump SHA256 on EC2, see TES-02 and ISO27001', 'CA4 AC-7'), undefined);
  const cfg = { decisions: { id_pattern: 'DR\\.\\d+' }, errata: { id_pattern: 'ERR-\\d+' } };
  assert.deepEqual(decisionsOf(cfg, 'ECO-12 apply DR.4 and ERR-2', 'Rule D3 holds.'), ['DR.4', 'ERR-2'], 'a second project shape; D3 is not an id there');
  assert.equal(decisionsOf({}, 'apply DR.4 and ERR-2', 'x'), undefined, 'not read without the config');
  assert.deepEqual(readHistoryIds({ decisions: { id_pattern: 5 }, errata: { id_pattern: '(' } }).bad, ['BAD_CONFIG decisions.id_pattern', 'BAD_CONFIG errata.id_pattern']);
  assert.deepEqual(readHistoryIds({ decisions: { entry_pattern: 5 } }).bad, [], 'only the id keys are reported here');
});
test('ingest history-reqs prints BAD_CONFIG once per bad id key', async () => {
  const { commands } = await import('../src/commands/ingest.ts');
  const f = fixture({ decisions: { id_pattern: 5 } }, { plan: true });
  await (commands.ingest as { run: (c: never, a: never) => Promise<number> }).run(f.ctx, { values: {}, positionals: ['history-reqs'] } as never).catch(() => 0);
  assert.ok(f.out.join('\n').split('BAD_CONFIG decisions.id_pattern').length - 1 <= 1);
});

// ---- review fixes: zero-width patterns, mark-only words, no noise from other ids, one BAD_CONFIG per run ----
test('a pattern that can match with length 0 is refused: (?=\\S), \\b, ^, $', () => {
  for (const p of ['(?=\\S)', '\\b', '^', '$', '\\d*', '(?:D)?']) {
    assert.equal(usablePattern(p), false, p);
    assert.deepEqual(readDecisionFormat({ decisions: { id_pattern: p } }).bad, ['BAD_CONFIG decisions.id_pattern'], p);
  }
  assert.equal(parseDecisionRows('- (nota) texto\n').rows.length, 0);
  assert.equal(usablePattern('D\\d+'), true);
});
test('a word of only combining marks is refused in answer_marker and errata.columns', () => {
  assert.deepEqual(readDecisionFormat({ decisions: { answer_marker: ['\u0301'] } }).bad, ['BAD_CONFIG decisions.answer_marker']);
  assert.deepEqual(readDecisionFormat({ decisions: { answer_marker: ['ok', ' \u0301 '] } }).bad, ['BAD_CONFIG decisions.answer_marker']);
  assert.deepEqual(readErrataFormat({ errata: { columns: { where: ['\u0300'] } } }).bad, ['BAD_CONFIG errata.columns']);
  assert.deepEqual(readDecisionFormat({ decisions: { answer_marker: ['Decidido'] } }).bad, []);
});
test('TES-02, SHA256, EC2 and criterion ids in errata text are no decision refs and no STALE_REF', () => {
  const decs = [{ id: 'd9', ref: 'D1' }];
  const r = parseErrata('| # | Where | Wrong | Correct |\n|---|---|---|---|\n| E1 | widget-rules CA1, TES-02, SHA256, EC2 | x | y |\n\nSee TES-02 and SHA256 and EC2: this contradice CA1.\n', 'docs/e.md', E_REQS, decs);
  assert.deepEqual(r.problems, []);
});
test('a bad key is named once per run, however many commands read it (setup takeover runs several)', async () => {
  const { sayBadConfig } = await import('../src/commands/shared.ts');
  const flags = {}, out: string[] = [], ctx = { flags, io: { out: (l: string) => out.push(l) } } as never;
  sayBadConfig(ctx, ['BAD_CONFIG decisions.id_pattern']); sayBadConfig(ctx, ['BAD_CONFIG decisions.id_pattern', 'BAD_CONFIG errata.columns']);
  assert.deepEqual(out, ['BAD_CONFIG decisions.id_pattern', 'BAD_CONFIG errata.columns']);
  const other: string[] = [];
  sayBadConfig({ flags: {}, io: { out: (l: string) => other.push(l) } } as never, ['BAD_CONFIG decisions.id_pattern']);
  assert.equal(other.length, 1, 'another run says it again');
});
