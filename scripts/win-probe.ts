// TEMPORARY (Windows debugging): runs every read command with no arguments in its own process with a short limit, to name the one that does not finish. Removed once the output is read.
import { spawnSync } from 'node:child_process';
import { registry } from '../src/registry.ts';

if (process.argv[2] === '--one') {
  const { copy, fixture, run, state } = await import('../test/helpers/cli-fixture.ts');
  state.FIX = await fixture();
  const r = await run(copy(), (process.argv[3] as string).split(' '));
  console.log(`code ${r.code}`);
  process.exit(0);
}
for (const [k, c] of registry) {
  if (c.risk !== 'read' || c.positionals[0] !== 0) continue;
  const t = Date.now();
  const r = spawnSync(process.execPath, [import.meta.filename, '--one', k], { encoding: 'utf8', timeout: 40000, stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(`WPROBE ${r.error ? 'HUNG' : 'done'} ${Math.round((Date.now() - t) / 1000)}s ${k} ${r.error ? '' : (r.stdout ?? '').trim().slice(-40)}`);
}
