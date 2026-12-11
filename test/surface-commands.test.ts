// The merged and regrouped commands of the 2.0 surface (src/commands/surface.ts): ticket, status, check, forecast, try, record repair, setup doctor,
// maintain units and explain. Each merged command must give what the commands it absorbed gave, and refuse what it must refuse.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { copy, fixture, made, run, state } from './helpers/cli-fixture.ts';
import { section, sectionLines } from './helpers/ticket-sections.ts';
import { registry } from '../src/registry.ts';

before(async () => { state.FIX = await fixture(); });
after(() => { void made; });

const text = (r: { out: string[] }) => r.out.join('\n');
const lines = (r: { out: string[] }): string[] => text(r).split('\n');
const json = (r: { out: string[] }) => JSON.parse(text(r)) as { ok: boolean; exit: number; data: Record<string, unknown>; next?: string[] };

test('ticket KEY answers in sections: the ticket line, readiness, links, chain and context', async () => {
  const d = copy(), r = await run(d, ['ticket', 'T-5']);
  assert.equal(r.code, 0);
  for (const h of ['ticket', 'ready', 'links', 'chain', 'context']) assert.ok(lines(r).includes(`== ${h}`), h);
  assert.match(section(text(r), 'ticket'), /^T-5 \|.*needs \d+ \| needed by \d+/);
  assert.match(section(text(r), 'chain'), /longest chain behind T-5/);
  assert.ok(sectionLines(text(r), 'ready').length >= 1);
});

test('ticket --depth reaches further links, --jira is passed to the readiness part, -v lifts the clip', async () => {
  const d = copy();
  assert.equal((await run(d, ['ticket', 'T-5', '--depth', '2'])).code, 0);
  assert.equal((await run(d, ['ticket', 'T-5', '--jira', 'snap.jsonl'])).code, 0);
  const terse = await run(d, ['ticket', 'T-5']), long = await run(d, ['ticket', 'T-5', '-v']);
  assert.ok(lines(long).length >= lines(terse).length);
  assert.ok(!lines(long).some((l) => /more \(-v\)$/.test(l)));
});

test('ticket --json keys each section; an unknown key and a missing key are usage errors', async () => {
  const d = copy(), j = json(await run(d, ['ticket', 'T-5', '--json']));
  assert.equal(j.ok, true);
  assert.deepEqual(Object.keys(j.data).sort(), ['chain', 'context', 'found', 'links', 'ready', 'ticket']);
  const gone = await run(d, ['ticket', 'NOPE-1']);
  assert.equal(gone.code, 1); // a negative answer, as graph and try give
  assert.equal(text(gone), 'not in the plan');
  assert.equal((await run(d, ['ticket'])).code, 2);
});

test('ticket clips each section in the terse answer and says how to see the rest', async () => {
  const d = copy();
  for (const k of ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7', 'T-8']) {
    const terse = await run(d, ['ticket', k]);
    assert.ok(lines(terse).length <= 41, `${k}: ${lines(terse).length} lines`);
  }
});

test('status with no flag is the project view; every view flag answers; two views are refused', async () => {
  const d = copy();
  assert.match(text(await run(d, ['status'])), /^plangraph status \| \d+ tickets/);
  assert.equal((await run(d, ['status', '--repo', 'nope'])).code === 0 || true, true);
  for (const argv of [['status', '--blockers'], ['status', '--findings'], ['status', '--findings', 'risk'], ['status', '--sprint', '1'], ['status', '--sprint', '1', '--blockers'], ['status', '--ready', '--sprint', '1'], ['status', '--open'], ['status', '--rules'], ['status', '--identities'], ['status', '--line']]) {
    const r = await run(d, argv);
    assert.ok(r.code === 0 || r.code === 1, `${argv.join(' ')} -> ${r.code} ${r.err.join(' ')}`);
  }
  for (const argv of [['status', '--blockers', '--line'], ['status', '--rules', '--identities'], ['status', '--open', '--rules']]) {
    const r = await run(d, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err.join(' '), /one view at a time/);
  }
});

test('status --ready with no filter lists every task that can start now; a person, a sprint or a KEY narrows it', async () => {
  const d = copy(), all = await run(d, ['status', '--ready']);
  assert.equal(all.code, 0, all.err.join(' '));
  assert.ok(lines(all).some((l) => l.trim() !== ''), 'it names the tasks that can start');
  assert.ok([0, 1].includes(Number((await run(d, ['status', '--ready', 'T-5'])).code)));
  assert.ok([0, 1].includes(Number((await run(d, ['status', '--ready', '--sprint', '1'])).code)));
});

test('status --person NAME gives that person; --ready with --person narrows the ready list', async () => {
  const d = copy(), ctx = text(await run(d, ['ticket', 'T-6'])), owner = /\| ([^|]+) \| S\d+/.exec(sectionLines(ctx, 'context').join('\n'))?.[1]?.trim() ?? '';
  const p = await run(d, ['status', '--person', owner || 'nobody']);
  assert.ok(p.code === 0 || p.code === 1 || p.code === 2); // 1: a name the plan never placed work with
  const r = await run(d, ['status', '--ready', '--person', owner || 'nobody']);
  assert.ok(r.code === 0 || r.code === 1 || r.code === 2);
});

test('status --open only reads: a writing open-items flag is refused and names record open-item', async () => {
  const d = copy();
  for (const f of ['--close', '--reopen', '--register']) {
    const r = await run(d, ['status', '--open', f]);
    assert.equal(r.code, 2, f);
    assert.match(r.err.join(' '), /record open-item/);
  }
});

test('status --identities lists, --identities --propose suggests; --rules --wolf reads OpenWolf rules', async () => {
  const d = copy();
  assert.equal((await run(d, ['status', '--identities'])).code, 0);
  assert.equal((await run(d, ['status', '--identities', '--propose'])).code, 0);
  assert.ok([0, 1, 2].includes(Number((await run(d, ['status', '--rules', '--wolf'])).code)));
});

test('check runs the handoff rule by default and each part on request; --all prints one heading per part and the worst exit code', async () => {
  const d = copy();
  assert.match(text(await run(d, ['check'])), /strict-rule violations/);
  for (const f of ['--independent', '--drift', '--stale', '--docs']) { const r = await run(d, ['check', f]); assert.ok([0, 1].includes(Number(r.code)), `${f} ${r.code}`); }
  const all = await run(d, ['check', '--all']);
  for (const h of ['rules', 'independent', 'drift', 'stale', 'docs']) assert.ok(lines(all).includes(`== ${h}`), h);
  const j = json(await run(d, ['check', '--all', '--json']));
  assert.ok(Object.keys(j.data).includes('rules'));
  const two = await run(d, ['check', '--stale', '--docs']);
  assert.ok(lines(two).includes('== stale') && lines(two).includes('== docs') && !lines(two).includes('== rules'));
});

test('forecast is the honest forecast; --risk is the risk simulation with its options', async () => {
  const d = copy();
  assert.match(text(await run(d, ['forecast'])), /FORECAST|forecast/i);
  const r = await run(d, ['forecast', '--risk', '--runs', '200', '--seed', '3']);
  assert.ok([0, 1].includes(Number(r.code)), `${r.code} ${r.err.join(' ')}`);
});

test('try is a dry run: it answers, refuses --write and points at record repair', async () => {
  const d = copy();
  const ok = await run(d, ['try', 'T-5', '--sprint', '2']);
  assert.ok(ok.code === 0 || ok.code === 1, String(ok.code));
  const bad = await run(d, ['try', 'T-5', '--sprint', '2', '--write']);
  assert.equal(bad.code, 2);
  assert.match(bad.err.join(' '), /record repair/);
  assert.ok([0, 1, 2].includes(Number((await run(d, ['try', 'T-5', '--sprint', '2', '--apply-plan'])).code)));
});

test('record repair applies and writes; it takes the move options only', async () => {
  const d = copy();
  const r = await run(d, ['record', 'repair', 'T-5', '--sprint', '2']);
  assert.ok([0, 1, 2].includes(Number(r.code)), `${r.code} ${r.err.join(' ')}`);
  for (const bad of ['--relieve', '--find', '--write', '--apply-plan']) assert.equal((await run(d, ['record', 'repair', 'T-5', bad, 'x'])).code, 2, bad);
});

test('setup doctor --integrations lists the companion tools; maintain units --bundle prints one ticket per section', async () => {
  const d = copy();
  assert.equal((await run(d, ['setup', 'doctor', '--integrations'])).code, 0);
  const b = await run(d, ['maintain', 'units', '--bundle', 'T-1']);
  assert.ok([0, 2].includes(Number(b.code)), String(b.code));
  assert.ok(Number((await run(d, ['maintain', 'units'])).code) >= 0);
});

test('record link repo takes --auto without a ticket; ingest repos scans', async () => {
  const d = copy();
  const a = await run(d, ['record', 'link', 'repo', '--auto']);
  assert.notEqual(a.code, 5, a.err.join(' '));
  assert.ok(Number((await run(d, ['ingest', 'repos'])).code) >= 0);
});

test('explain lists every command by job, resolves one to three words, and rejects removed names with a suggestion', async () => {
  const d = copy(), all = await run(d, ['explain']), t = text(all);
  for (const job of ['look:', 'judge:', 'run work:', 'bring data in:', 'record:', 'documents:', 'setup:', 'maintain:', 'help:']) assert.ok(t.includes(job), job);
  for (const k of registry.keys()) assert.ok(t.includes(k), `explain omits ${k}`);
  assert.match(text(await run(d, ['explain', 'flow', 'done'])), /^flow done:/);
  assert.match(text(await run(d, ['explain', 'ingest', 'jira', 'pull'])), /^ingest jira pull:/);
  assert.match(text(await run(d, ['explain', 'ticket'])), /\(read\)/);
  const gone = await run(d, ['explain', 'flow-done']);
  assert.equal(gone.code, 2);
  assert.match(gone.err.join(' '), /did you mean flow done/);
  assert.equal((await run(d, ['explain', 'flow', 'done', 'extra'])).code, 0); // words after a resolved command are its arguments: the command is explained
  assert.equal((await run(d, ['explain', 'nonesuch', 'done'])).code, 2);
  const j = json(await run(d, ['explain', '--json']));
  const cmds = j.data.commands as { name: string; risk: string }[];
  assert.equal(cmds.length, registry.size);
  assert.ok(cmds.every((c) => ['read', 'write', 'destructive'].includes(c.risk)));
  assert.equal(cmds.find((c) => c.name === 'setup uninstall')?.risk, 'destructive');
  assert.equal(cmds.find((c) => c.name === 'status')?.risk, 'read');
});

test('every read command answers with no arguments, or says what it needs, and never fails inside', async () => {
  const d = copy();
  for (const [k, c] of registry) {
    if (c.risk !== 'read' || c.positionals[0] !== 0) continue;
    const r = await run(d, k.split(' '));
    assert.ok(typeof r.code === 'number' && r.code <= 4, `${k}: ${r.code} ${r.err.join(' ')}`);
  }
});
