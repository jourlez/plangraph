// A changed `sources.docs` setting takes effect on the next run, without --full; through main() over a real clone.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, space } from './ingest-source-kit.ts';
import type { Json } from './ingest-source-kit.ts';
import { commit } from './sources-git-kit.ts';
import './helpers/account-home.ts';

after(cleanup);

test('lowering docs.max_text_bytes or narrowing docs.text_kinds rereads an unchanged clone', async () => {
  const s = await space(1);
  commit(path.join(s.ws, 'repo-0'), 'docs', { 'docs/long.md': `# Long\n\n${'word '.repeat(2000)}\n` }, { name: 'Ana Torres', email: 'ana.torres@acme.example' });
  const set = (docs: Json): void => { const f = path.join(s.dir, 'config.json'); fs.writeFileSync(f, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), sources: { docs } }, null, 2)}\n`); };
  const long = (): Json => s.live('doc').find((d) => d.path === 'docs/long.md') as Json;
  const run = async (): Promise<string> => { const r = await s.run(['ingest', 'source', 'docs']); assert.equal(r.code, 0, [...r.out, ...r.err].join('\n')); return r.out.join('\n'); };
  set({});
  await run();
  const whole = String(long().text).length;
  assert.match(await run(), /\(delta\), 0 rows read/, 'the same settings read nothing again');
  set({ max_text_bytes: 1024 });
  await run();
  assert.ok(String(long().text).length <= 1024 && whole > 1024);
  set({ max_text_bytes: 1024, text_kinds: ['readme'] });
  await run();
  assert.equal(long().text, undefined);
});
