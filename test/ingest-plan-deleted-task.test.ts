// A task that is missing from a plan document (deleted, or a heading with a typo) keeps every xref and link recorded for it: `ingest plan` deletes neither. When the task is really gone,
// `record drop` puts a tombstone under those rows, which `--undo` takes away again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const REL = 'docs/superpowers/plans/2026-01-01-alpha.md', TWO = 'sp:2026-01-01-alpha/2';
const plan = (second: string): string => ['# Alpha Plan', '', '### Task 1: money helpers', '', '**Points:** 3', '', second, '', '**Points:** 3', ''].join('\n');
const WHOLE = plan('### Task 2: budget rules'), TYPO = plan('### Taks 2: budget rules');
type World = Awaited<ReturnType<typeof makeWorld>>;
const ok = async (w: World, argv: string[]): Promise<string> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.out.join('\n')}\n${r.err.join('\n')}`); return r.out.join('\n'); };
const check = async (w: World): Promise<string> => { await ok(w, ['maintain', 'build']); const r = await w.run(['check']); return [...r.out, ...r.err].join('\n'); };
/** The xrefs and links that name task 2. */
function named(w: World): string[] {
  const store = openStore({ dir: w.dir, root: w.root }), rows = (kind: 'xref' | 'link') => store.readKind(kind, { defaults: false }) as Array<Record<string, unknown>>;
  return [...rows('xref').filter((x) => x.id === TWO).map((x) => `xref ${String(x.xid)}`), ...rows('link').filter((l) => l.from === TWO).map((l) => `link ${String(l.to)}`)].sort();
}
const BOTH = ['link sp:x/9', 'xref ABC-890'];

/** Task 2 tracked and linked by hand, then the document read again without it. */
async function orphaned() {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'] });
  fs.mkdirSync(path.join(w.root, path.dirname(REL)), { recursive: true });
  const read = async (text: string): Promise<void> => { fs.writeFileSync(path.join(w.root, REL), text); await ok(w, ['ingest', 'plan', REL, '--ledger', 'none']); };
  await read(WHOLE);
  await ok(w, ['record', 'link', 'plan', TWO, '--track', 'ABC-890']);
  const store = openStore({ dir: w.dir, root: w.root });
  store.writeKind('link', [...(store.readKind('link', { defaults: false }) as never[]), { from: TWO, from_type: 'ticket', rel: 'touches', to: 'sp:x/9', to_type: 'ticket' }] as never);
  await read(TYPO);
  return { w, read };
}

test('ingest plan keeps the xrefs and links of a task its document lost, and check names the command', async () => {
  const { w, read } = await orphaned();
  assert.deepEqual(named(w), BOTH);
  const failing = await check(w);
  assert.match(failing, new RegExp(`XREF_MISSING_NODE .*plangraph record drop ${TWO} --reason TEXT`));
  assert.match(failing, /LINK_MISSING_NODE .*plangraph record drop/);
  await read(WHOLE); // the typo corrected: the task is back with what was recorded
  assert.deepEqual(named(w), BOTH);
  assert.doesNotMatch(await check(w), /MISSING_NODE/);
});

test('record drop takes a key that has only xrefs and links, loses nothing, and --undo reverses it', async () => {
  const { w, read } = await orphaned();
  assert.match(await ok(w, ['record', 'drop', TWO, '--reason', 'gone', '--dry-run']), /would drop 1/);
  assert.match(await check(w), /XREF_MISSING_NODE/);
  await ok(w, ['record', 'drop', TWO, '--reason', 'gone']);
  assert.deepEqual(named(w), BOTH);
  assert.doesNotMatch(await check(w), /MISSING_NODE/);
  assert.equal((await w.run(['record', 'drop', TWO, '--reason', 'again'])).code, 2);
  await ok(w, ['record', 'drop', TWO, '--undo']);
  assert.deepEqual(named(w), BOTH);
  assert.match(await check(w), /XREF_MISSING_NODE/);
  await ok(w, ['record', 'drop', TWO, '--reason', 'gone']);
  await ok(w, ['record', 'drop', TWO, '--undo']);
  await read(WHOLE);
  assert.doesNotMatch(await check(w), /MISSING_NODE/);
  assert.match(await ok(w, ['ticket', TWO]), /budget rules/);
  assert.equal((await w.run(['record', 'drop', 'sp:2026-01-01-alpha/77', '--reason', 'x'])).code, 2); // a key nothing names is still unknown
});
