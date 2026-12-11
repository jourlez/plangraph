// Usage errors and rare branches of three small commands, each asserted on the exit code and the message: record capacity, record sprint, and the AGENTS.md block planner.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, run, tmp, world } from './helpers/hook-world.ts';
import { planAgentsBlock, hasAgentsBlock } from '../src/commands/agents-block.ts';
import { AGENTS_START, AGENTS_END } from '../lib/steer.ts';

after(cleanup);
const go = async (root: string, ...argv: string[]) => { const r = await run(root, argv); return { code: r.code, text: [...r.out, ...r.err].join('\n') }; };

test('record capacity: each usage error names what is missing; a known person, a note and a range are accepted', async () => {
  const w = world(), p = 'ana';
  for (const [argv, msg] of [
    [['record', 'capacity', p, '--cap', '4'], /needs --sprint N or --sprint N-M/], [['record', 'capacity', p, '--sprint', '3'], /needs --cap POINTS/],
    [['record', 'capacity', p, '--sprint', '3', '--cap', '-1'], /--cap: expected a number of 0 or more/], [['record', 'capacity', p, '--sprint', '3', '--cap', '100001'], /--cap is a number of points/],
    [['record', 'capacity', p, '--sprint', 'x', '--cap', '4'], /--sprint takes a sprint number or a range/], [['record', 'capacity', p, '--sprint', '5-3', '--cap', '4'], /--sprint takes a sprint number or a range/],
    [['record', 'capacity', p, '--sprint', '1-60', '--cap', '4'], /at most 52 sprints/], [['record', 'capacity', p, '--sprint', '0', '--cap', '4'], /--sprint takes/],
    [['record', 'capacity', ' padded', '--sprint', '3', '--cap', '4'], /needs the person as the first argument/], [['record', 'capacity', 'x'.repeat(81), '--sprint', '3', '--cap', '4'], /needs the person/],
  ] as Array<[string[], RegExp]>) { const r = await go(w.root, ...argv); assert.equal(r.code, 2, argv.join(' ')); assert.match(r.text, msg, argv.join(' ')); }
  const added = await go(w.root, 'record', 'capacity', 'newbie', '--sprint', '3-4', '--cap', '2', '--note', 'half days');
  assert.equal(added.code, 0, added.text); assert.match(added.text, /capacity: newbie S3-S4 cap 2 \(person added\); the configured cap is \d+/);
  const known = await go(w.root, 'record', 'capacity', 'newbie', '--sprint', '5', '--cap', '99999');
  assert.equal(known.code, 0); assert.doesNotMatch(known.text, /person added/); assert.match(known.text, /\(a row above it changes nothing: rows only lower a cap\)/);
});

test('record sprint: number, options, state, dates, pairing and order are each refused with their own message; a row keeps its other fields', async () => {
  const w = world();
  for (const [argv, msg] of [
    [['record', 'sprint', '0', '--state', 'closed'], /needs a sprint number from 1/], [['record', 'sprint', 'abc', '--state', 'closed'], /needs a sprint number from 1/], [['record', 'sprint', '3'], /needs --start and --end, or --state/],
    [['record', 'sprint', '3', '--state', 'later'], /--state must be closed, active or future/], [['record', 'sprint', '3', '--start', '2026-02-30', '--end', '2026-03-01'], /--start must be a calendar day/],
    [['record', 'sprint', '3', '--start', 'soon', '--end', '2026-03-01'], /--start must be a calendar day/], [['record', 'sprint', '3', '--start', '2026-03-01', '--end', '2026-13-01'], /--end must be a calendar day/],
    [['record', 'sprint', '3', '--start', '2026-03-01'], /needs both --start and --end/], [['record', 'sprint', '3', '--start', '2026-03-09', '--end', '2026-03-01'], /--start must not be after --end/],
  ] as Array<[string[], RegExp]>) { const r = await go(w.root, ...argv); assert.equal(r.code, 2, argv.join(' ')); assert.match(r.text, msg, argv.join(' ')); }
  const a = await go(w.root, 'record', 'sprint', '3', '--state', 'CLOSED'); assert.equal(a.code, 0, a.text); assert.match(a.text, /^sprint 3: state closed$/m);
  const b = await go(w.root, 'record', 'sprint', '3', '--start', '2026-03-01', '--end', '2026-03-14'); assert.equal(b.code, 0, b.text); assert.match(b.text, /^sprint 3: state closed, start 2026-03-01, end 2026-03-14$/m);
  const c = await go(w.root, 'record', 'sprint', '4', '--start', '2026-03-15', '--end', '2026-03-15'); assert.match(c.text, /^sprint 4: start 2026-03-15, end 2026-03-15$/m);
});

test('the AGENTS.md block: created, appended (empty, ending in a line end, not), CRLF kept, updated, unchanged, unpaired or doubled markers refused, unreadable refused', () => {
  const root = tmp(), f = path.join(root, 'AGENTS.md'), block = (eol: string): string => [AGENTS_START, AGENTS_END].join(eol);
  assert.equal(hasAgentsBlock(root), false);
  const created = planAgentsBlock(root, undefined); assert.equal(created.action, 'created'); assert.ok(created.text.startsWith(AGENTS_START) && created.text.endsWith(`${AGENTS_END}\n`));
  fs.writeFileSync(f, ''); const empty = planAgentsBlock(root, undefined); assert.equal(empty.action, 'appended'); assert.ok(empty.text.startsWith(AGENTS_START));
  fs.writeFileSync(f, '# mine\n'); const nl = planAgentsBlock(root, undefined); assert.equal(nl.action, 'appended'); assert.ok(nl.text.startsWith(`# mine\n\n${AGENTS_START}\n`));
  fs.writeFileSync(f, '# mine'); const bare = planAgentsBlock(root, undefined); assert.ok(bare.text.startsWith(`# mine\n\n${AGENTS_START}\n`));
  fs.writeFileSync(f, '# mine\r\nline\r\n'); const crlf = planAgentsBlock(root, undefined); assert.ok(crlf.text.startsWith(`# mine\r\nline\r\n\r\n${AGENTS_START}\r\n`)); assert.ok(crlf.text.endsWith(`${AGENTS_END}\r\n`));
  fs.writeFileSync(f, crlf.text); assert.equal(planAgentsBlock(root, undefined).action, 'unchanged'); assert.equal(hasAgentsBlock(root), true);
  fs.writeFileSync(f, `before\n${AGENTS_START}\nstale text\n${AGENTS_END}\nafter\n`); const upd = planAgentsBlock(root, undefined); assert.equal(upd.action, 'updated'); assert.ok(upd.text.startsWith('before\n') && upd.text.endsWith('\nafter\n') && !upd.text.includes('stale text'));
  for (const bad of [`${AGENTS_START}\nonly a start\n`, `only an end\n${AGENTS_END}\n`, `${AGENTS_END}\n${AGENTS_START}\n`, `${block('\n')}\n${block('\n')}\n`]) { fs.writeFileSync(f, bad); assert.throws(() => planAgentsBlock(root, undefined), /marker without its pair, or more than one block/); }
  fs.writeFileSync(f, 'x'.repeat((1 << 20) + 1)); assert.throws(() => planAgentsBlock(root, undefined), /not a readable text file of at most 1 MiB/); assert.equal(hasAgentsBlock(root), false);
  assert.equal(planAgentsBlock(root, 'docs/OTHER.md').label, 'docs/OTHER.md');
});
