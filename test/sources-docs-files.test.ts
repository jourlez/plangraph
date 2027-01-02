// sources.docs.files: extra files outside any clone become doc rows of the unit local/files, with ticket keys as `documents` edges; links, folders, secret
// files and non-text files are excluded with an open item, never read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDocsSource } from '../lib/sources/docs/index.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { makeCtx, problems } from './sources-git-kit.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-docs-files-'));
const w = (name: string, text: string): string => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };

test('extra files: a checklist becomes a doc row with its ticket keys, the rest is excluded and explained', async () => {
  const list = w('checklist.md', '# Release checklist\n\n- [ ] ST-5461 turn on\n- [x] ST-5152 done\n'), note = w('note.txt', 'plain ST-1 text'), bin = w('image.png', 'x'), env = w('.env', 'TOKEN=1');
  const link = path.join(dir, 'link.md'); fs.symlinkSync(list, link);
  const files = [list, note, bin, env, link, dir, path.join(dir, 'missing.md')];
  const source = createDocsSource({ roots: [], files, projects: ['ST'] }), ctx = makeCtx(), sink = memorySink();
  const units = await source.plan(ctx);
  assert.deepEqual(units.map((u) => u.id), ['local/files']);
  const run = await source.load(units[0] as never, sink, ctx);
  assert.deepEqual(problems(sink), []);
  assert.equal(run.fetched, 2);
  assert.equal(run.excluded.length, 5);
  assert.equal(run.openItems.length, 5);
  assert.deepEqual(sink.rows('doc').map((d) => d.id).sort(), [`local/files:${list}`, `local/files:${note}`].sort());
  const doc = sink.rows('doc').find((d) => d.id === `local/files:${list}`);
  assert.equal(doc?.title, 'Release checklist');
  assert.deepEqual((doc?.refs as { work_items: string[] } | undefined)?.work_items, ['jira:ST-5152', 'jira:ST-5461']);
  assert.deepEqual(sink.rows('edge').map((e) => e.id).sort(), [`documents|local/files:${list}|jira:ST-5152`, `documents|local/files:${list}|jira:ST-5461`, `documents|local/files:${note}|jira:ST-1`].sort());
});

test('extra files: a text cut to the byte limit is a limit item of that file', async () => {
  const long = w('long.md', `# L\n\n${'word '.repeat(2000)}`), s = createDocsSource({ roots: [], files: [long], maxTextBytes: 2048 }), ctx = makeCtx();
  const run = await s.load((await s.plan(ctx))[0] as never, memorySink(), ctx);
  assert.deepEqual(run.openItems.map((o) => [o.class, o.subject]), [['limit', `docs-text:local/files:${long}`]]);
});

test('extra files: a file removed between runs is marked gone, and no files configured plans no unit', async () => {
  const a = w('a.md', '# A\n'), b = w('b.md', '# B\n'), sink = memorySink();
  const run = async (files: string[]): Promise<void> => { const s = createDocsSource({ roots: [], files }), ctx = makeCtx(); for (const u of await s.plan(ctx)) await s.load(u, sink, ctx); };
  await run([a, b]);
  await run([a]);
  assert.equal(sink.gone('doc').includes(`local/files:${b}`), true);
  assert.deepEqual((await createDocsSource({ roots: [] }).plan(makeCtx())).map((u) => u.id), []);
});
