// A task deleted from a plan document (no mark) leaves no xref or link on a node that is gone, and its tracker key is free again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const REL = 'docs/superpowers/plans/2026-01-01-alpha.md', ONE = 'sp:2026-01-01-alpha/1', TWO = 'sp:2026-01-01-alpha/2';
const plan = (tasks: number): string => ['# Alpha Plan', '', ...['money helpers', 'budget rules'].slice(0, tasks).flatMap((t, i) => [`### Task ${i + 1}: ${t}`, '', '**Points:** 3', ''])].join('\n');
type World = Awaited<ReturnType<typeof makeWorld>>;
const ok = async (w: World, argv: string[]): Promise<string> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.out.join('\n')}\n${r.err.join('\n')}`); return r.out.join('\n'); };

async function linked() {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'] });
  fs.mkdirSync(path.join(w.root, path.dirname(REL)), { recursive: true });
  const write = (tasks: number): void => { fs.writeFileSync(path.join(w.root, REL), plan(tasks)); };
  write(2);
  await ok(w, ['ingest', 'plan', REL, '--ledger', 'none']);
  await ok(w, ['record', 'link', 'plan', TWO, '--track', 'ABC-890']);
  const store = openStore({ dir: w.dir, root: w.root });
  store.writeKind('link', [...(store.readKind('link', { defaults: false }) as never[]), { from: TWO, from_type: 'ticket', rel: 'touches', to: 'sp:x/9', to_type: 'ticket' }] as never);
  await ok(w, ['record', 'link', 'needs', TWO, 'sp:x/9']);
  await ok(w, ['record', 'link', 'needs', 'sp:x/9', ONE]);
  return { w, write };
}
const clean = async (w: World): Promise<void> => {
  await ok(w, ['maintain', 'build']);
  const r = await w.run(['check']), text = [...r.out, ...r.err].join('\n');
  assert.doesNotMatch(text, /MISSING_NODE/);
  await ok(w, ['record', 'link', 'plan', ONE, '--track', 'ABC-890']);
};

test('ingest plan of a document that lost a task releases what named it', async () => {
  const { w, write } = await linked();
  write(1);
  assert.match(await ok(w, ['ingest', 'plan', REL, '--ledger', 'none']), /ABC-890/);
  await clean(w);
});

test('an xref a graph already holds for a task that is gone is removed by the next ingest of its plan', async () => {
  const { w, write } = await linked();
  write(1);
  // what an earlier version left: the ticket and its ref row gone, the xref and the link kept
  const store = openStore({ dir: w.dir, root: w.root });
  store.writeKind('ref', (store.readKind('ref', { defaults: false }) as Array<{ key: string }>).filter((r) => r.key !== TWO) as never);
  store.writeKind('ticket', (store.readKind('ticket', { defaults: false }) as Array<{ key: string }>).filter((r) => r.key !== TWO) as never);
  await ok(w, ['maintain', 'build']);
  assert.match((await w.run(['check'])).out.join('\n'), /XREF_MISSING_NODE/);
  await ok(w, ['ingest', 'plan', REL, '--ledger', 'none']);
  await clean(w);
});
