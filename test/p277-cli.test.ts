// The CLI says one thing in every place: explain lists only options the invocation accepts (or marks where each belongs) and names the
// retired commands from the real table.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { main } from '../src/cli.ts';
import { retiredNames } from '../src/errors.ts';

const say = async (argv: string[]) => { const out: string[] = []; const code = await main(argv, { io: { out: (s: string) => out.push(s), err: () => undefined }, cwd: os.tmpdir() }); return { code, text: out.join('\n') }; };

test('explain marks each option that belongs to one mode and hides what a subcommand refuses', async () => {
  assert.match((await say(['explain', 'check'])).text, /--strict \(with --independent\)/);
  assert.match((await say(['explain', 'ingest'])).text, /--dry-run \(with trace\)/);
  assert.doesNotMatch((await say(['explain', 'ingest', 'requirements'])).text, /--dry-run|--strict/);
  assert.match((await say(['explain', 'ingest', 'trace'])).text, /--dry-run/);
  assert.match((await say(['explain', 'forecast'])).text, /--runs N \(with --risk\)/);
});

test('explain lists the retired names from the real table, each with its new form', async () => {
  const line = (await say(['explain'])).text.split('\n').find((l) => l.startsWith('retired names: ')) as string;
  assert.ok(line);
  for (const n of retiredNames()) assert.ok(line.includes(n), n);
  for (const old of ['ready', 'chain', 'whatif', 'verify', 'stale', 'sync', 'sprint', 'blockers', 'person', 'findings', 'simulate']) assert.match(line, new RegExp(`(^|[ ;])${old} -> `), old);
  assert.match(line, /sync -> check --drift/);
});
