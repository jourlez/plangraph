// A retired 1.x name answers where it went, and its try: line points at the explain of that new home (not at `explain explain`).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const run = (args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { encoding: 'utf8', env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } });

for (const [args, home] of [[['chain'], 'ticket'], [['neighbors'], 'graph'], [['sprint'], 'status']] as const) {
  test(`${args.join(' ')} exits 2 and tries plangraph explain ${home}`, () => {
    const r = run([...args]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^error: \w+ (is part of|is now) /);
    assert.match(r.stderr, new RegExp(`^try: plangraph explain ${home}$`, 'm'));
  });
}

// `explain NAME` for a retired name is not an error: it prints the help of the command that replaced it, after one `renamed:` line.
for (const [name, home] of [['chain', 'ticket'], ['neighbors', 'graph'], ['ready', 'ticket'], ['context', 'ticket'], ['map', 'status'], ['blockers', 'status'], ['findings', 'status'], ['sprint', 'status'], ['person', 'status'], ['rules', 'status'], ['verify', 'check'], ['stale', 'check'], ['simulate', 'forecast'], ['whatif', 'try'], ['sync', 'check']] as const) {
  test(`explain ${name} prints the help of ${home}, after one renamed line, and exits 0`, () => {
    const r = run(['explain', name]), real = run(['explain', home]);
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, '');
    const [first, ...rest] = r.stdout.split('\n');
    assert.match(first as string, new RegExp(`^renamed: ${name} (is part of|is now) .*plangraph ${home}`));
    assert.equal(rest.join('\n'), real.stdout, 'the rest is exactly the help of the new home');
  });
}
