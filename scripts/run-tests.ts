// Runs test files with node:test, the longest recorded ones first (scripts/test-timings.json). `node --test` sorts its files by name, so a long file whose name comes late
// starts last and runs alone at the end. Same runner, same isolation (one process per file) and same reporter as `node --test FILES`.
// Usage: node scripts/run-tests.ts [--serial] GROUP|FILE...   (GROUP: a group of scripts/ci-tests.ts; --serial: one file at a time, in name order)
// Exit 0 when every test passed, 1 when one failed or the run ended without a result, 2 on a bad argument or no file.
import fs from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { GROUP_NAMES, groups, testFiles } from './ci-tests.ts';
import type { GroupName } from './ci-tests.ts';

/** The files by recorded seconds, longest first; a file with no record comes first of all, since it may be long. Same files, same count. */
export const longestFirst = (files: readonly string[], timings: Readonly<Record<string, number>>): string[] =>
  [...files].sort((a, b) => (timings[b] ?? Infinity) - (timings[a] ?? Infinity) || (a < b ? -1 : 1));

function main(argv: string[]): void {
  const serial = argv.includes('--serial'), names = argv.filter((a) => a !== '--serial');
  const files = names.length === 1 && GROUP_NAMES.includes(names[0] as GroupName) ? groups(testFiles())[names[0] as GroupName] : names; // the name was just checked
  if (!files.length || files.some((f) => f.startsWith('-') || !fs.existsSync(f))) { console.error(`usage: node scripts/run-tests.ts [--serial] ${GROUP_NAMES.join('|')}|FILE...`); process.exitCode = 2; return; }
  const timings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings.json'), 'utf8')) as Record<string, number>;
  const ordered = (serial ? [...files].sort() : longestFirst(files, timings)).map((f) => path.resolve(f));
  process.exitCode = 1; // until the final summary says otherwise
  run({ files: ordered, concurrency: serial ? 1 : true })
    .on('test:summary', (d) => { if (d.file === undefined) process.exitCode = d.success ? 0 : 1; }) // the summary with no file is the one of the whole run
    .compose(new spec()).pipe(process.stdout);
}

if (import.meta.main) main(process.argv.slice(2));
