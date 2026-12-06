// Task 12: older ref-less requirement ids (R-<6hex>, sourced from .plangraph/cache/reqs/<stem>.md) are noticed when the document is re-ingested,
// and a second run of the writing commands changes nothing in a git clone.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, tmp, git, made } from './helpers/cli-fixture.ts';
import { readNodeKind } from '../lib/ingest/write.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const SPEC = '# Widget Rules\n\n## Acceptance criteria\n\n- CA1: A widget over the limit is held.\n- CA2: A label is printed.\n';
const PLAN = '# Widget Plan\n\n**Goal:** a widget\n\n### Task 1: Base\n\nCovers: CA1\n\n**Files:**\n- Create: `src/a.js`\n';

async function repo(): Promise<string> {
  const d = tmp();
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  fs.mkdirSync(path.join(d, 'docs/specs'), { recursive: true }); fs.mkdirSync(path.join(d, 'docs/superpowers/plans'), { recursive: true });
  fs.writeFileSync(path.join(d, 'docs/specs/widget.md'), SPEC);
  fs.writeFileSync(path.join(d, 'docs/superpowers/plans/2026-01-01-widget.md'), PLAN);
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'docs');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  return d;
}
test('older ref-less R-<6hex> nodes with the document stem are noticed, and only --prune drops them', async () => {
  const d = await repo();
  const { updateNodes } = await import('../lib/ingest/write.ts');
  const ctx = { root: d, dir: path.join(d, '.plangraph'), env: {}, now: () => new Date('2026-11-29T00:00:00Z') } as never;
  const ids = ['R-abc000', 'R-abc001'];
  updateNodes(ctx, (t) => { for (const [i, id] of ids.entries()) t.write('requirement', { id, type: 'requirement', status: 'proposed', text: `old ${i}`, source: `.plangraph/cache/reqs/widget.md#L${i}` } as never); });
  const other = { id: 'R-def000', type: 'requirement', status: 'proposed', text: 'other doc', source: '.plangraph/cache/reqs/gadget.md#L1' };
  updateNodes(ctx, (t) => { t.write('requirement', other as never); });
  const a = await run(d, ['ingest', 'requirements', 'docs/specs/widget.md']);
  assert.equal(a.code, 4); // refused before any write: the new ids would double the older nodes
  const text = a.out.join('\n');
  assert.match(text, /ID_SCHEME_CHANGED: 2 older requirement node\(s\) for docs\/specs\/widget\.md \(ids R-<6hex>, no refs\): nothing of this document was written/);
  assert.equal(readNodeKind(ctx, 'requirement').filter((n) => typeof n.ref === 'string').length, 0); // no new node beside the older ones
  assert.equal(readNodeKind(ctx, 'requirement').filter((n) => ids.includes(n.id) && n.status !== 'dropped').length, 2); // nothing deleted without --prune
  const b = await run(d, ['ingest', 'requirements', 'docs/specs/widget.md', '--prune']);
  assert.equal(b.code, 0);
  const left = readNodeKind(ctx, 'requirement');
  for (const id of ids) assert.equal(left.find((n) => n.id === id)?.status, 'dropped');
  assert.notEqual(left.find((n) => n.id === 'R-def000')?.status, 'dropped'); // another stem stays
  const c = await run(d, ['ingest', 'requirements', 'docs/specs/widget.md']);
  assert.doesNotMatch(c.out.join('\n'), /ID_SCHEME_CHANGED/); // dropped nodes are not counted again
});

test('a second run of requirements, build, trace and export changes no file name, inode or content', async () => {
  const d = await repo();
  const steps = [['ingest', 'requirements', 'docs/specs/widget.md'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'export']];
  const all = (): Record<string, string> => {
    const o: Record<string, string> = {};
    const walk = (rel: string): void => { for (const e of fs.readdirSync(path.join(d, rel), { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else if (/^\.plangraph\/(nodes|runs)\//.test(r)) { const f = path.join(d, r); o[r] = `${fs.statSync(f).ino}:${fs.readFileSync(f, 'utf8')}`; }
    } };
    walk('.plangraph'); return o;
  };
  for (const s of steps) assert.equal((await run(d, s)).code, 0, s.join(' '));
  const status = git(d, 'status', '--short').toString(), files = all();
  for (const s of steps) assert.equal((await run(d, s)).code, 0, s.join(' '));
  assert.equal(git(d, 'status', '--short').toString(), status);
  assert.deepEqual(all(), files);
});

test('2.7.7: a criterion the document no longer holds is marked gone (its tickets see it removed); back in the document it is live again', async () => {
  const d = await repo(), ctx = { root: d, dir: path.join(d, '.plangraph'), env: {}, now: () => new Date('2026-11-29T00:00:00Z') } as never;
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/widget.md'])).code, 0);
  const doc = path.join(d, 'docs/specs/widget.md');
  fs.writeFileSync(doc, SPEC.replace('CA2', 'CA900'));
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/widget.md'])).code, 0);
  const old = () => readNodeKind(ctx, 'requirement').find((n) => n.ref === 'CA2');
  assert.equal(old()?.gone, true);
  assert.notEqual(old()?.status, 'dropped');
  fs.writeFileSync(doc, SPEC);
  assert.equal((await run(d, ['ingest', 'requirements', 'docs/specs/widget.md'])).code, 0);
  assert.equal(old()?.gone, undefined);
  const { reqTextDep } = await import('../lib/stale.ts');
  const dep = reqTextDep([{ id: 'R-1', ref: 'CA2', text: 't', gone: true }, { id: 'R-2', ref: 'CA1', text: 'u' }], [{ rel: 'satisfies', to_type: 'requirement', from: 'T-1', to: 'R-1' }, { rel: 'satisfies', to_type: 'requirement', from: 'T-1', to: 'R-2' }]);
  assert.deepEqual(dep('T-1').map((x) => x.id), ['R-2']); // the gone criterion is not a live dependency: a ticket that cited it is stale
});
