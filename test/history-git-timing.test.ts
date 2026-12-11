// ingestGit over 20,000 commits within a wall-clock bound. A timing file (scripts/ci-tests.ts): it runs serially, alone, and its assertions run
// only under CI_SLOW=1, which the CI slow job, `npm test` and `npm run test:coverage` set. Correctness of ingestGit: test/history-git.test.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ingestGit } from '../lib/history/git.ts';
import { makeGit } from '../lib/gitsafe.ts';
import { fastRepo, T0 } from './helpers/gitrepo.ts';
import type { Repo } from './helpers/gitrepo.ts';
import { KEY } from './helpers/git-key.ts';

const keep: Repo[] = [];
after(() => { for (const r of keep) r.cleanup(); });

test('20,000 commits mine within the bound', { skip: process.env.CI_SLOW === '1' ? false : 'set CI_SLOW=1 to run the timing assertion' }, async () => {
  const r = fastRepo(20000); keep.push(r);
  const dir = path.join(r.dir, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  const now = new Date((T0 + 20000 * 60 + 86400) * 1000);
  const c = { ctx: { root: r.dir, dir, git: makeGit(r.dir), now: () => now, config: () => ({}), io: { out: () => {}, err: () => {} } } as never };
  const t = Date.now();
  const res = await ingestGit(c.ctx, { key: KEY });
  const ms = Date.now() - t;
  console.log(`ingest 20000 commits: ${ms} ms`);
  assert.ok(res.written > 0);
  assert.ok(ms < 4_000, `took ${ms} ms`);
});
