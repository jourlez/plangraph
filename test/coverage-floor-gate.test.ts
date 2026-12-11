// Branches of src/commands/report.ts (`docs report --audience client` and its refusals) that no other test reached, so the per-file coverage floor holds. In-process through src/cli.ts main, as test/flow-keys.test.ts does.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run as cliRun, tmp, made, git } from './helpers/cli-fixture.ts';
import { writePlanFile } from './helpers/plan-dir.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const run = async (cwd: string, args: string[]) => { const r = await cliRun(cwd, args); return { status: Number(r.code), out: r.out.join('\n'), err: r.err.join('\n') }; };
const ok = async (cwd: string, ...args: string[]): Promise<string> => { const r = await run(cwd, args); assert.equal(r.status, 0, `${args.join(' ')}: ${r.err}${r.out}`); return r.out; };

/** Three tasks without a summary: two placed with Ana in sprint 1, one with an owner and no placement; a named person and one without a name. */
async function repo(): Promise<string> {
  const d = tmp();
  git(d, 'init', '-q');
  await ok(d, 'setup', 'init');
  const b = path.join(d, '.plangraph');
  writePlanFile(b, 'tickets.jsonl', jl([{ key: 'sp:a/1', sp: 1 }, { key: 'sp:a/2', sp: 1 }, { key: 'sp:a/3', sp: 2, owner: 'Ben' }]));
  writePlanFile(b, 'people.jsonl', jl([{ id: 'Ana', name: 'Ana A' }, { id: 'Ben' }]));
  writePlanFile(b, 'edges.jsonl', jl([{ consumer: 'sp:a/2', producer: 'sp:a/1', kind: 'needs' }]));
  writePlanFile(b, 'schedule.jsonl', jl([{ key: 'sp:a/1', owner: 'Ana', sprint: 1 }, { key: 'sp:a/2', owner: 'Ana', sprint: 1 }]));
  await ok(d, 'record', 'link', 'plan', 'sp:a/1', '--track', 'PRJ-1');
  await ok(d, 'maintain', 'build');
  return d;
}

test('docs report --audience client writes the client page, and refuses --jira, a bad audience and an output path that is a file', async () => {
  const d = await repo();
  await ok(d, 'record', 'drop', 'sp:a/2', '--reason', 'scope change'); // a schedule version with a parent: the page lists a scope change
  await ok(d, 'maintain', 'build');
  await ok(d, 'docs', 'report', '--audience', 'client');
  assert.ok(fs.existsSync(path.join(d, '.plangraph', 'client-report.md')) || fs.readdirSync(d, { recursive: true }).some((f) => String(f).endsWith('client-report.md')));
  const withJira = await run(d, ['docs', 'report', '--audience', 'client', '--jira', 'x.jsonl', '--as-of', '2026-11-20']);
  assert.equal(withJira.status, 2); assert.match(withJira.err, /--audience client does not take --jira/);
  const bad = await run(d, ['docs', 'report', '--audience', 'team']);
  assert.equal(bad.status, 2); assert.match(bad.err, /--audience must be client/);
  fs.writeFileSync(path.join(d, 'afile'), 'x');
  const file = await run(d, ['docs', 'report', '--out', 'afile']);
  assert.equal(file.status, 2); assert.match(file.err, /not a directory/);
});
