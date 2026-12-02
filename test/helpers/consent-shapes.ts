// Shared by test/consent-classify.test.ts and test/consent-hook.test.ts (fix round 3 of the consent hook).
const growth = (step: string, n: number, seed: string, end: string) => `${seed}; ${Array.from({ length: n }, () => step).join('; ')}; ${end}`;
/** Fix round 3: shapes whose work grew with path components or variable size; each must gate (true) in well under a second. */
export const SLOW_WRITES = [
  `cp x /tmp/${'a/'.repeat(8000)}`,
  `echo x > /tmp/${'a/'.repeat(8000)}`,
  `L=/tmp/${'a/'.repeat(7000)}; true $L/1 $L/2 $L/3 $L/4; cp /tmp/evil ~/.config/plangraph/jira-sites.json`,
  growth('A=$A$A$A$A', 12, 'A=aaaaaaaa', 'true $A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
  growth('A=$A$A$A$A', 6, 'A=a/a/a/a/', 'true /tmp/$A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
  growth('printf -v A %s $A$A$A$A', 12, 'A=aaaaaaaa', 'true $A; cp /tmp/evil ~/.config/plangraph/jira-sites.json'),
];
