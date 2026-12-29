// A ticket may be linked to a second plan document (`record link plan`). Its own document (the file whose name makes its key) stays the one the plan is read from and written to.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const DIR = 'docs/superpowers/plans';
const OWN = `${DIR}/2026-02-02-own.md`, OTHER = `${DIR}/2026-01-01-other.md`; // the other one sorts first, so it is the first entry of the ref row
const plan = (name: string, more: readonly string[] = []): string => [`# ${name} Plan`, '', `### Task 1: ${name} money helpers`, '', '**Points:** 3', '', '**Files:**', `- Create: \`src/${name}.ts\``, '', ...more.flatMap((t, i) => [`### Task ${i + 2}: ${t}`, ''])].join('\n');

const ok = async (w: Awaited<ReturnType<typeof makeWorld>>, argv: string[]): Promise<void> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.err.join('\n')}`); };

async function linked(more: readonly string[] = []) {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'], config: { conformance: { epics: true } } });
  fs.mkdirSync(path.join(w.root, DIR), { recursive: true });
  for (const [rel, name] of [[OWN, 'own'], [OTHER, 'other']] as const) {
    fs.writeFileSync(path.join(w.root, rel), plan(name, name === 'own' ? more : []));
    await ok(w, ['ingest', 'plan', rel, '--ledger', 'none']);
  }
  await ok(w, ['record', 'link', 'plan', 'sp:2026-02-02-own/1', OTHER, '--tasks', '1']);
  return { w, read: (rel: string): string => fs.readFileSync(path.join(w.root, rel), 'utf8') };
}

test('a plan of a ticket that is also linked to a second plan is read again; a second file of the same name is still refused', async () => {
  const { w } = await linked();
  const again = await w.run(['ingest', 'plan', OWN, '--ledger', 'none']);
  assert.equal(again.code, 0, again.err.join('\n'));
  const twin = 'docs/twin/2026-02-02-own.md';
  fs.mkdirSync(path.join(w.root, 'docs/twin'), { recursive: true });
  fs.writeFileSync(path.join(w.root, twin), plan('twin'));
  const refused = await w.run(['ingest', 'plan', twin, '--ledger', 'none']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.err.join('\n'), /one key slug/);
});

test('record retitle and record split write the own document of a ticket linked to a second plan', async () => {
  const { w, read } = await linked(), before = read(OTHER);
  fs.writeFileSync(path.join(w.root, 'titles.json'), JSON.stringify({ 'sp:2026-02-02-own/1': 'Add the money helpers' }));
  await ok(w, ['record', 'retitle', '--from', 'titles.json', '--write']);
  assert.match(read(OWN), /### Task 1: Add the money helpers\n/);
  assert.equal(read(OTHER), before);
  fs.writeFileSync(path.join(w.root, 'split.json'), JSON.stringify([{ task: 'sp:2026-02-02-own/1', parts: [{ title: 'Add money', points: 1 }, { title: 'Format money', points: 2 }] }]));
  await ok(w, ['record', 'split', '--from', 'split.json', '--write']);
  assert.match(read(OWN), /Format money/);
  assert.equal(read(OTHER), before);
});

test('check --conformance counts a ticket linked to a second plan under its own document', async () => {
  const { w } = await linked();
  await ok(w, ['maintain', 'build']);
  const r = await w.run(['check', '--conformance', '-v']);
  assert.equal(r.code, 0, r.out.join('\n'));
  assert.match(r.out.join('\n'), /ok +epics: 0 violation/);
});

test('a renamed plan file is still detected when one of its tickets is linked to a second plan', async () => {
  const { w, read } = await linked(['budget rules', 'money report']), renamed = `${DIR}/2026-03-03-renamed.md`;
  fs.renameSync(path.join(w.root, OWN), path.join(w.root, renamed));
  const refused = await w.run(['ingest', 'plan', renamed, '--ledger', 'none']);
  assert.notEqual(refused.code, 0, refused.out.join('\n'));
  assert.match(refused.err.join('\n'), /plan file is gone \(renamed\?\)/);
  await ok(w, ['ingest', 'plan', renamed, '--ledger', 'none', '--was', OWN]);
  const tickets = (openStore({ dir: w.dir, root: w.root }).readKind('ticket', { defaults: false }) as Array<{ key: string }>).map((t) => t.key).filter((k) => k.startsWith('sp:2026-')).sort();
  assert.deepEqual(tickets, ['sp:2026-01-01-other', 'sp:2026-01-01-other/1', 'sp:2026-03-03-renamed', 'sp:2026-03-03-renamed/1', 'sp:2026-03-03-renamed/2', 'sp:2026-03-03-renamed/3']);
  await ok(w, ['ingest', 'plan', renamed, '--ledger', 'none']);
  assert.match(read(renamed), /own money helpers/);
});
