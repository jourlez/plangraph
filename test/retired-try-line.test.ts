// A retired 1.x name answers where it went, and its try: line points at the explain of that new home (not at `explain explain`).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const run = (args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { encoding: 'utf8', env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } });

for (const [args, home] of [[['chain'], 'ticket'], [['neighbors'], 'graph'], [['explain', 'ready'], 'ticket'], [['explain', 'sync'], 'check'], [['sprint'], 'status']] as const) {
  test(`${args.join(' ')} exits 2 and tries plangraph explain ${home}`, () => {
    const r = run([...args]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^error: \w+ (is part of|is now) /);
    assert.match(r.stderr, new RegExp(`^try: plangraph explain ${home}$`, 'm'));
  });
}
