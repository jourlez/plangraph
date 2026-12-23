// Re-reading a plan document: a dropped task stays dropped however often the document is read; a declared Lag reaches every link of its task, the tracker's included;
// a link the plan restates is stored once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import type { World } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';

const task = (n: number, extra = ''): string => `### Task ${n}: part ${n}\n\n${extra}- [ ] **Step 1: build it**\n\n`;
const doc = (...tasks: string[]): string => `# Demo Implementation Plan\n\n**Goal:** g\n\n---\n\n${tasks.join('')}`;
const PLAN = 'docs/superpowers/plans/2026-01-01-demo.md';
const KEY = (n: number): string => `sp:2026-01-01-demo/${n}`;

async function world(text: string): Promise<World> {
  const w = await makeWorld({ tickets: [{ key: 'sp:other/1', sp: 1 }] });
  write(w, text);
  await ok(w, ['ingest', 'plan', PLAN]);
  return w;
}
const write = (w: World, text: string): void => { fs.mkdirSync(path.join(w.root, path.dirname(PLAN)), { recursive: true }); fs.writeFileSync(path.join(w.root, PLAN), text); };
async function ok(w: World, argv: string[]): Promise<void> { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${r.err.join('\n')}\n${r.out.join('\n')}`); }
const rows = (w: World, kind: 'ticket' | 'edge'): Array<Record<string, unknown>> => openStore({ dir: w.dir, root: w.root }).readKind(kind, { defaults: false }) as Array<Record<string, unknown>>;

test('a task removed with record drop stays removed after the document is read twice more', async () => {
  const w = await world(doc(task(1), task(2)));
  await ok(w, ['record', 'drop', KEY(2), '--reason', 'cut']);
  await ok(w, ['ingest', 'plan', PLAN]);
  await ok(w, ['ingest', 'plan', PLAN]);
  assert.ok(!rows(w, 'ticket').some((t) => t.key === KEY(2)));
});

test('a Lag reaches a link adopted from the tracker or added by hand, before or after the document is read', async () => {
  const w = await world(doc(task(1, '**Lag:** 2\n\n')));
  await ok(w, ['record', 'link', 'needs', KEY(1), 'sp:other/1']);
  const lag = (): unknown => rows(w, 'edge').find((e) => e.producer === 'sp:other/1')?.lag;
  assert.equal(lag(), 2, 'added after the plan was read');
  await ok(w, ['ingest', 'plan', PLAN]);
  assert.equal(lag(), 2, 'kept on re-read');
  write(w, doc(task(1)));
  await ok(w, ['ingest', 'plan', PLAN]);
  assert.equal(lag(), undefined, 'the line was removed from the document');
  write(w, doc(task(1, '**Lag:** 1\n\n')));
  await ok(w, ['ingest', 'plan', PLAN]);
  assert.equal(lag(), 1, 'declared after the link existed');
});

test('a link the plan restates with Extends is stored once and the index builds', async () => {
  const w = await world(doc(task(1)));
  openStore({ dir: w.dir, root: w.root }).addRows('edge', [{ consumer: KEY(1), producer: 'sp:other/1', kind: 'tracker_blocks', note: 'x' }]);
  write(w, doc(task(1, '**Extends:** sp:other/1\n\n')));
  await ok(w, ['ingest', 'plan', PLAN]);
  assert.equal(rows(w, 'edge').filter((e) => e.consumer === KEY(1) && e.producer === 'sp:other/1').length, 1);
  await ok(w, ['maintain', 'build']);
});
