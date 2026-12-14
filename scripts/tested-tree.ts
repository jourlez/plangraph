// Remember which git trees the related tests already passed on, so the same work is never run twice.
// `mark`: record the tree of the index (what the commit being made will hold); run by pre-commit after its tests pass.
// `check`: exit 0 when the tree of HEAD is recorded (pre-push then skips its tests), 1 when it is not.
// The record is one empty file per tree under the git directory (never in the work tree, never pushed). A tree is content only, so the same
// files in another commit, a rebase or an amend still match, and any changed file gives a new tree that has to be tested.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const git = (...a: string[]): string => execFileSync('git', a, { encoding: 'utf8' }).trim();
const stampDir = (): string => path.resolve(git('rev-parse', '--git-path', 'plangraph-tested'));

export function mark(): string {
  const tree = git('write-tree');
  fs.mkdirSync(stampDir(), { recursive: true });
  fs.writeFileSync(path.join(stampDir(), tree), '');
  return tree;
}
export function checked(): boolean {
  return fs.existsSync(path.join(stampDir(), git('rev-parse', 'HEAD^{tree}')));
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const mode = process.argv[2];
  if (mode === 'mark') mark();
  else if (mode === 'check') process.exit(checked() ? 0 : 1);
  else { process.stderr.write('usage: tested-tree.ts mark | check\n'); process.exit(2); }
}
