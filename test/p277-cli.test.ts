// The CLI says one thing in every place: explain lists only options the invocation accepts (or marks where each belongs) and names the
// nothing about commands that no longer exist.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { main } from '../src/cli.ts';

const say = async (argv: string[]) => { const out: string[] = []; const code = await main(argv, { io: { out: (s: string) => out.push(s), err: () => undefined }, cwd: os.tmpdir() }); return { code, text: out.join('\n') }; };

test('explain marks each option that belongs to one mode and hides what a subcommand refuses', async () => {
  assert.match((await say(['explain', 'check'])).text, /--strict \(with --independent\)/);
  assert.match((await say(['explain', 'ingest'])).text, /--dry-run \(with trace\)/);
  assert.doesNotMatch((await say(['explain', 'ingest', 'requirements'])).text, /--dry-run|--strict/);
  assert.match((await say(['explain', 'ingest', 'trace'])).text, /--dry-run/);
  assert.match((await say(['explain', 'forecast'])).text, /--runs N \(with --risk\)/);
});

test('explain lists no removed command names, and a removed name is one unknown-command error', async () => {
  assert.doesNotMatch((await say(['explain'])).text, /->/);
  const r = await say(['chain']);
  assert.equal(r.code, 2);
});
