// Guard: the status of a ticket is read through one definition (lib/done.ts). Only these files hold a SQL string that selects jira_status, and each
// takes the effective status through done.ts or done-source.ts (or receives the tracker statuses).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorld } from './helpers/world.ts';
import { readStoreAt } from '../lib/planstore.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DERIVER = 'src/db.ts'; // format 6: the index build is where the derived status is written (lib/status-derive.ts holds the rule); it reads the column to update it, it is not a reader of "done"
const ALLOW = ['lib/graph/views.ts', 'src/commands/done-source.ts', 'src/commands/hook-prompt.ts', DERIVER];
const walk = (d: string): string[] => fs.readdirSync(path.join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []));
const LITERAL = /(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const selectsStatus = (src: string): boolean => [...src.matchAll(LITERAL)].some((m) => /jira_status/.test(m[2] as string) && /\b(?:SELECT|FROM ticket|JOIN ticket)\b/i.test(m[2] as string));

test('only the allowlisted files select jira_status in SQL, and each goes through done.ts / done-source.ts', () => {
  const hits = [...walk('src'), ...walk('lib')].filter((f) => selectsStatus(fs.readFileSync(path.join(ROOT, f), 'utf8'))).map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(hits, [...ALLOW].sort());
  assert.match(fs.readFileSync(path.join(ROOT, DERIVER), 'utf8'), /from '\.\.\/lib\/status-derive\.ts'/, 'the derivation point uses the one rule');
  for (const f of ALLOW.filter((x) => x !== DERIVER)) assert.match(fs.readFileSync(path.join(ROOT, f), 'utf8'), /from '(?:\.\.\/)*(?:\.\/)?(?:lib\/|\.\.\/\.\.\/lib\/|\.\.\/)?done(?:-source)?\.ts'|from '\.\/done-source\.ts'|from '\.\.\/done\.ts'/, f);
});

test('an inline jira_status with no fingerprint row stays (the owner data)', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:g/1', sp: 1 }] });
  const node = path.join(w.dir, 'nodes', 'ticket');
  const file = (fs.readdirSync(node, { recursive: true }) as string[]).map((n) => path.join(node, n)).find((p) => fs.statSync(p).isFile() && fs.readFileSync(p, 'utf8').includes('sp:g/1')) as string;
  fs.rmSync(path.join(w.dir, 'runs', 'fingerprints'), { recursive: true, force: true }); // no fingerprint row at all
  const text = fs.readFileSync(file, 'utf8'), lines = text.split('\n');
  fs.writeFileSync(file, [lines[0], 'jira_status "Done"', ...lines.slice(1)].join('\n'));
  const back = (readStoreAt(w.dir).readKinds(['ticket']) as [Array<Record<string, unknown>>])[0].find((r) => r.key === 'sp:g/1');
  assert.equal(back?.jira_status, 'Done');
});
