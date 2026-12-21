// record retitle: the heading line is rewritten (alias kept), nothing else moves; a dry run writes nothing; a bad id or title is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { retitlePlanText } from '../lib/retitle-plan.ts';
import { makeWorld } from './helpers/world.ts';

const PLAN = ['# Acme Plan', '', '### Task 1: [guard] Money helpers (pure)', '', '**Points:** 3', '', '**Files:**', '- Create: `src/money.ts`', '', '### Task 2 (closed, not built): Budget rules', '', '**Points:** 2', ''].join('\n');

test('retitlePlanText: only heading lines change, the alias stays, an unchanged title counts zero', () => {
  const r = retitlePlanText(PLAN, '2026-01-01-acme.md', new Map([['1', 'Add the pure money helpers'], ['2', 'Budget rules']]));
  assert.equal(r.changed, 2);
  assert.match(r.text, /### Task 1: \[guard\] Add the pure money helpers\n/);
  assert.match(r.text, /### Task 2: Budget rules\n/);
  assert.equal(retitlePlanText(r.text, '2026-01-01-acme.md', new Map([['1', 'Add the pure money helpers']])).changed, 0);
  assert.throws(() => retitlePlanText(PLAN, 'a.md', new Map([['9', 'x']])), /not in a.md/);
  assert.throws(() => retitlePlanText(PLAN, 'a.md', new Map([['1', '  ']])), /one line/);
});

test('record retitle: dry run, then --write rewrites the document and the ticket title follows', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'] });
  const rel = 'docs/superpowers/plans/2026-01-01-acme.md';
  fs.mkdirSync(path.join(w.root, 'docs/superpowers/plans'), { recursive: true });
  fs.writeFileSync(path.join(w.root, rel), PLAN);
  assert.equal((await w.run(['ingest', 'plan', rel, '--owner', 'ana', '--sprint', '1'])).code, 0);
  fs.writeFileSync(path.join(w.root, 'titles.json'), JSON.stringify({ 'sp:2026-01-01-acme/1': 'Add the pure money helpers' }));
  const dry = await w.run(['record', 'retitle', '--from', 'titles.json']);
  assert.match(dry.out.join('\n'), /1 title\(s\) would change/);
  assert.equal(fs.readFileSync(path.join(w.root, rel), 'utf8'), PLAN);
  const done = await w.run(['record', 'retitle', '--from', 'titles.json', '--write']);
  assert.equal(done.code, 0, done.err.join('\n'));
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  assert.match(await w.text(['ticket', 'sp:2026-01-01-acme/1']), /Add the pure money helpers/);
  fs.writeFileSync(path.join(w.root, 'bad.json'), JSON.stringify({ 'sp:2026-01-01-acme/77': 'x' }));
  assert.notEqual((await w.run(['record', 'retitle', '--from', 'bad.json'])).code, 0);
});
