// record drop and the sprint review on a dropped ticket, and the automation lines of setup doctor under a kill switch. Asserted on printed lines and exit codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { run } from './helpers/cli-fixture.ts';

const text = (r: { out: string[]; err: string[] }): string => [...r.out, ...r.err].join('\n');

test('record drop: refused mixes, a dry run, the drop, the review that no longer carries it over, and the undo', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:p/1', sp: 2, sprint: 1 }, { key: 'sp:p/2', sp: 3, sprint: 1, jira_status: 'Done' }], config: { current_sprint: 1 } });
  const both = await w.run(['record', 'drop', 'sp:p/1', '--undo', '--dry-run']);
  assert.equal(both.code, 2);
  assert.match(text(both), /--undo and --dry-run do not go together/);
  const long = await w.run(['record', 'drop', 'x'.repeat(201), '--reason', 'r']);
  assert.equal(long.code, 2);
  assert.match(text(long), /at most 200 characters/);
  assert.equal((await w.run(['record', 'drop', 'sp:p/1'])).code, 2, 'a drop needs a reason');
  const dry = await w.run(['record', 'drop', 'sp:p/1', '--reason', 'cut', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.match(dry.out.join('\n'), /^would drop 1, keep 0 done$/m);
  const real = await w.run(['record', 'drop', 'sp:p/1', '--reason', 'cut']);
  assert.match(real.out.join('\n'), /^dropped 1, kept 0 done$/m);
  assert.equal((await w.run(['record', 'drop', 'sp:p/1', '--reason', 'cut'])).code, 2, 'a ticket that is already dropped is unknown');
  await w.run(['maintain', 'build']);
  const review = await w.run(['status', '--sprint', '1', '--review']);
  assert.match(review.out.join('\n'), /^sprint 1 review$/m);
  assert.match(review.out.join("\n"), /^added unknown, carried over 0 \(0 tickets\)$/m, "the dropped ticket is no longer carried over");
  const undo = await w.run(['record', 'drop', 'sp:p/1', '--undo']);
  assert.match(undo.out.join('\n'), /^restored 1$/m);
  const again = await w.run(['record', 'drop', 'sp:p/1', '--undo']);
  assert.equal(again.code, 1);
  assert.match(again.out.join('\n'), /nothing to restore: sp:p\/1 is not dropped/);
});

test('setup doctor names a kill switch and a githooks directory in its automation lines', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:p/1', sp: 1 }] });
  fs.mkdirSync(path.join(w.root, '.githooks'));
  const off = await run(w.root, ['setup', 'doctor'], { PLANGRAPH_AUTO: 'off' });
  assert.equal(off.code, 0, text(off));
  assert.match(off.out.join('\n'), /^automation: activation off \(killed by env PLANGRAPH_AUTO=off\)$/m);
  assert.match(off.out.join('\n'), /git hooks are optional and not required; \.githooks exists/);
  const on = await run(w.root, ['setup', 'doctor'], {});
  assert.match(on.out.join('\n'), /^automation: activation on$/m);
  assert.match(on.out.join('\n'), /^automation: graph 1 tickets, card validated, intent facts too small$/m);
});
