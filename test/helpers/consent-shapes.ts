// Shared by test/consent-classify.test.ts and test/consent-hook.test.ts (fix round 3 of the consent hook).
const growth = (step: string, n: number, seed: string, end: string) => `${seed}; ${Array.from({ length: n }, () => step).join('; ')}; ${end}`;
/** Fix round 3: shapes whose work grew with path components or variable size; each must gate (true) in well under a second. */
export const SLOW_WRITES = [
  `cp x ~/.config/plangraph/${'a/'.repeat(8000)}`, // over the path caps: not resolved, gated by its text (the protected directory)
  `echo x > /tmp/${'a/'.repeat(8000)}`,
  `L=/tmp/${'a/'.repeat(7000)}; true $L/1 $L/2 $L/3 $L/4; cp /tmp/evil ~/.config/plangraph/jira-sites.json`,
  growth('A=$A$A$A$A', 12, 'A=aaaaaaaa', 'true $A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
  growth('A=$A$A$A$A', 6, 'A=a/a/a/a/', 'true /tmp/$A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
  growth('printf -v A %s $A$A$A$A', 12, 'A=aaaaaaaa', 'true $A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
];

const long = (n: number) => 'lorem ipsum dolor sit amet, '.repeat(Math.ceil(n / 28)).slice(0, n);
/** Fix round 4, A: ordinary commands with one argument over 4 KiB or 64 `/` components; none may be gated (auto and bypass would deny them). */
export const LONG_ARGS = [
  `git commit -m "${long(4400)}"`,
  `MSG="${long(4400)}"; git commit -m "$MSG"`,
  `gh pr create --title x --body "${long(4400)}"`,
  `python3 -c 'print(1) # ${long(5000)}'`,
  `node -e 'console.log(1) // ${long(5000)}'`,
  `curl "https://api.example.invalid/repos/o/r/contents/${'d/'.repeat(66)}"`,
  `cp x /tmp/${'a/'.repeat(8000)}`,
  `L=/tmp/${'a/'.repeat(7000)}; true $L/1 $L/2 $L/3 $L/4`,
  `A=aaaaaaaa; ${Array.from({ length: 12 }, () => 'A=$A$A$A$A').join('; ')}; git commit -m "$A"`,
];
/** Fix round 4, B: a write by any tool after a `cd` that cannot be resolved and whose text looks protected; each must gate. */
export const SUSPECT_CD = [
  'cd "$(echo ~/.config/plangraph)" && cp -r /tmp/e/. .',
  'cd "$(echo ~/.config/plangraph)" && rsync -a /tmp/e/ ./',
  'cd "$(echo ~/.config/plangraph)" && tar -xf /tmp/e.tar',
  'cd "$(echo ~/.config/plangraph)" && echo x > x',
  'cd "$(echo ~/.config/plangraph)" && cp /tmp/e x',
  'cd `echo ~/.config/plangraph` && cp -r /tmp/e/. .',
  'cd "$(echo ~/.config/plangraph)" && cd sub && unzip /tmp/e.zip',
  'D=$(echo ~/.config/plangraph); cd $D && cp -r /tmp/e/. .',
  'pushd "$(echo ~/.config/plangraph)" && cp /tmp/e ..',
];
/** Everyday commands after a `cd` that cannot be resolved and does not look protected; none may be gated. */
export const EVERYDAY_CD = [
  'cd "$(git rev-parse --show-toplevel)" && git status',
  'cd $DIR && git add -A && git commit -m x',
  'cd "$(git rev-parse --show-toplevel)" && npm run build > build.log',
  'cd "$(dirname "$0")" && mkdir -p out',
];
