// record split: a dry run writes nothing; --write rewrites the plan document, ingests it again, links each part, copies the schedule.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';

const PLAN = ['# Acme Plan', '', '**Goal:** x', '', '### Task 1: Money helpers', '', '**Points:** 8', '', '**Files:**', '- Create: `src/money.ts`', '', '- [ ] **Step 1: do it**', ''].join('\n');

test('record split: dry run, then --write gives one task per tracker issue', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:x/9', epic: 'sp:x', sp: 1 }], epics: ['sp:x'] });
  const rel = 'docs/superpowers/plans/2026-01-01-acme.md';
  fs.mkdirSync(path.join(w.root, 'docs/superpowers/plans'), { recursive: true });
  fs.writeFileSync(path.join(w.root, rel), PLAN);
  const ing = await w.run(['ingest', 'plan', rel, '--owner', 'ana', '--sprint', '1']);
  assert.equal(ing.code, 0, ing.err.join('\n'));
  fs.writeFileSync(path.join(w.root, 'split.json'), JSON.stringify([{ task: 'sp:2026-01-01-acme/1', parts: [{ title: 'Add money helpers', points: 5, jira: 'ACM-1' }, { title: 'Add money docs', points: 3, jira: 'ACM-2' }] }]));
  const dry = await w.run(['record', 'split', '--from', 'split.json']);
  assert.equal(dry.code, 0, dry.err.join('\n'));
  assert.match(dry.out.join('\n'), /would become 2 tasks/);
  assert.equal(fs.readFileSync(path.join(w.root, rel), 'utf8'), PLAN, 'a dry run writes nothing');
  const done = await w.run(['record', 'split', '--from', 'split.json', '--write']);
  assert.equal(done.code, 0, done.err.join('\n'));
  assert.match(done.out.join('\n'), /split 1 task\(s\) into 2 \(1 new\): 2 tracker key\(s\) linked, 1 schedule row/);
  assert.match(fs.readFileSync(path.join(w.root, rel), 'utf8'), /### Task 1\.p2: Add money docs/);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  const t = await w.text(['ticket', 'sp:2026-01-01-acme/1.p2']);
  assert.match(t, /Add money docs/);
  assert.match(t, /ACM-2/);
  assert.equal((await w.run(['record', 'split', '--from', 'missing.json'])).code !== 0, true);
});
