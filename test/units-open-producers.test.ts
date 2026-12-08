// `maintain units --stale --open-producers` (2.10.0): the stale set narrowed to the tickets with at least one producer that is not done
// (done as doneIn says: a closed Jira status, or impl_status done for an sp: task). Four stale tickets: only done producers, only an open
// producer, both, none. The unit files and sizes are the same code path as without the flag.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp, git, jl } from './helpers/cli-fixture.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { genPlan } from './fixtures/gen.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const text = (r: { out: string[] }): string => r.out.flatMap((l) => l.split('\n')).join('\n');

// T-1 is done, T-2 is open (both without a refs row, so neither is stale). T-3 needs T-1; T-4 needs T-2; T-5 needs both; T-6 needs nothing.
// Each of T-3 to T-6 has a refs row whose file fingerprint is out of date, so each is stale by itself.
async function workspace(): Promise<string> {
  const d = tmp();
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'src.js'), 'x\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'files');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const p = genPlan({ n: 6, people: 2, density: 0, seed: 3 });
  p.tickets[0]!.jira_status = 'Done';
  const edge = (consumer: string, producer: string) => ({ consumer, producer, kind: 'plan_need', note: '' });
  const b = path.join(d, '.plangraph');
  fs.writeFileSync(path.join(b, 'tickets.jsonl'), jl(p.tickets));
  fs.writeFileSync(path.join(b, 'edges.jsonl'), jl([edge('T-3', 'T-1'), edge('T-4', 'T-2'), edge('T-5', 'T-1'), edge('T-5', 'T-2')]));
  fs.writeFileSync(path.join(b, 'schedule.jsonl'), jl(p.schedule));
  fs.writeFileSync(path.join(b, 'refs.jsonl'), jl(['T-3', 'T-4', 'T-5', 'T-6'].map((key) => ({ key, plans: [], files: { 'src.js': 1 }, fp_files: '', jira_updated: '', audited_at: '' }))));
  fs.writeFileSync(path.join(b, 'config.json'), JSON.stringify(p.config));
  adoptPlanDir(b);
  assert.equal((await run(d, ['maintain', 'build'])).code, 0);
  return d;
}
const unitsOf = (out: string): string[][] => (JSON.parse(fs.readFileSync(path.join(out, 'units.json'), 'utf8')) as Array<{ keys: string[] }>).map((u) => u.keys);

test('without the flag all four stale tickets are selected', async () => {
  const d = await workspace(), out = path.join(d, 'u-all');
  const r = await run(d, ['maintain', 'units', '--stale', '--size', '3', '--out', out]);
  assert.equal(r.code, 0, text(r));
  assert.match(text(r), /^4 tickets -> 2 units in /m);
  assert.doesNotMatch(text(r), /have an open producer/);
  assert.deepEqual(unitsOf(out).flat(), ['T-3', 'T-4', 'T-5', 'T-6']);
});

test('--open-producers keeps the tickets with an open producer and names both counts', async () => {
  const d = await workspace(), out = path.join(d, 'u-open');
  const r = await run(d, ['maintain', 'units', '--stale', '--open-producers', '--size', '3', '--out', out]);
  assert.equal(r.code, 0, text(r));
  assert.match(text(r), /^2 of 4 stale tickets have an open producer: 1 units$/m);
  assert.match(text(r), /^2 tickets -> 1 units in /m);
  const units = unitsOf(out);
  assert.deepEqual(units.flat(), ['T-4', 'T-5']); // not T-3 (only a done producer) and not T-6 (no producer)
  assert.equal(units.length, Math.ceil(2 / 3));
  assert.equal(fs.readdirSync(out).filter((f) => f.endsWith('.md')).length, units.length);
});

test('--open-producers needs --stale and does not combine with --bundle', async () => {
  const d = await workspace();
  const a = await run(d, ['maintain', 'units', '--keys', 'T-3', '--open-producers', '--out', path.join(d, 'u-x')]);
  assert.equal(a.code, 2, text(a));
  assert.match(a.err.join('\n'), /--open-producers narrows the --stale set/);
  const b = await run(d, ['maintain', 'units', '--bundle', 'T-3', '--open-producers']);
  assert.equal(b.code, 2, text(b));
  assert.match(b.err.join('\n'), /--open-producers narrows the --stale set/);
});
