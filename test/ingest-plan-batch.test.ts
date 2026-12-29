// `ingest plan` on a graph with flow events: the marks of a plan are applied after the plan was written, so nothing on that path may need the index to be current.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';

const DIR = 'docs/superpowers/plans';
const A = `${DIR}/2026-01-01-alpha.md`, B = `${DIR}/2026-01-02-beta.md`;
const plan = (name: string, marked: boolean): string => [`# ${name} Plan`, '', `### Task 1: ${name} money helpers`, '', '**Points:** 3', '', `### Task 2: ${name} budget rules`, '', ...(marked ? ['**Removed:** not needed', ''] : []), '**Points:** 2', ''].join('\n');
type World = Awaited<ReturnType<typeof makeWorld>>;
const ok = async (w: World, argv: string[]): Promise<string> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.out.join('\n')}\n${r.err.join('\n')}`); return r.out.join('\n'); };
/** Every file of the graph that is source of truth (the index and the caches are derived). */
function text(dir: string): string {
  const out: string[] = [];
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const f = path.join(d, e.name); if (['cache', '.txn', '.git'].includes(e.name) || e.name.startsWith('plangraph.sqlite') || e.name.startsWith('solver')) continue; if (e.isDirectory()) walk(f); else out.push(path.relative(dir, f), fs.readFileSync(f, 'utf8')); } };
  walk(dir);
  return out.join('\n');
}

async function twoPlans() {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'] });
  fs.mkdirSync(path.join(w.root, DIR), { recursive: true });
  const write = (marked: boolean): void => { fs.writeFileSync(path.join(w.root, A), plan('alpha', marked)); fs.writeFileSync(path.join(w.root, B), plan('beta', marked)); };
  write(false);
  await ok(w, ['ingest', 'plan', DIR]);
  await ok(w, ['maintain', 'build']);
  await ok(w, ['flow', 'claim', 'sp:2026-01-01-alpha/1', '--by', 'ana']); // any event: the marks then derive the task states
  await ok(w, ['maintain', 'build']);
  write(true);
  fs.writeFileSync(path.join(w.root, A), plan('alpha', false).replace('alpha money helpers', 'alpha money functions')); // the first plan of the folder only changes text
  return { w };
}

test('a folder of plans with removed tasks is ingested whole, and a second run changes nothing', async () => {
  const { w } = await twoPlans();
  assert.match(await ok(w, ['ingest', 'plan', DIR]), /batch: 2 of 2 plans ingested/);
  const after = text(w.dir);
  await ok(w, ['ingest', 'plan', DIR]);
  assert.equal(text(w.dir), after);
});

test('one plan whose text changed beside a removed mark is ingested', async () => {
  const { w } = await twoPlans();
  fs.writeFileSync(path.join(w.root, A), plan('alpha', true).replace('alpha money helpers', 'alpha money functions'));
  await ok(w, ['ingest', 'plan', A]);
});
