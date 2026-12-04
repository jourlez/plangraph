// The hook asks only when a command could grant trust, approve an alias or connect a site. Cases from a real session (a plangraph testing session on a
// repository with a `.plangraph` folder, where the person was asked about almost every command even in bypassPermissions):
// a literal `$` (a regex anchor in single quotes), a `.plangraph` path, a plain help command. The real expansions and the real gated commands still ask.
import './helpers/account-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { consentHook } from '../src/commands/consent.ts';

const decide = (command: string, mode = 'bypassPermissions'): string =>
  JSON.parse(consentHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/work/repo', permission_mode: mode }), {})).hookSpecificOutput?.permissionDecision ?? 'none';

const QUIET = [
  `plangraph status '^a$'`, `plangraph status '$'`, `plangraph status 'a$b'`, `plangraph status '\${HOME}'`, `plangraph status \\$x`, `plangraph status $'a$b'`, `plangraph status "a\\$b"`,
  `plangraph record link plan --track-map docs/jira/jira-keys.json --id-pattern '^T:([a-z0-9-]+)#([A-Za-z0-9-]+)(?:\\.p[0-9]+)?$' --epic-pattern '^E:([a-z0-9-]+)$'`,
  `cd /Users/x/Code/nugora && plangraph record link plan --track-map docs/jira/jira-keys.json --id-pattern '^T:([a-z0-9-]+)#(\\d+)$' --write`,
  `PLANGRAPH_DIR=.plangraph plangraph status`, `cat .plangraph/config.json`, `ls .plangraph/cache | head`, `cd /Users/x/plangraph-site-trust-consent && for i in $(seq 1 3); do echo $i; done`,
  `plangraph setup doctor '$'`, `plangraph setup takeover --from fetch '^a$'`, `plangraph explain setup trust`, `plangraph explain setup connect`, `plangraph --help`, `plangraph setup trust --help`,
  `git log --grep='^fix$'`, `plangraph ticket ECO-1000 | head`, `plangraph status 2>&1 | tail -5`,
  // a variable after a literal subcommand that is not `setup` cannot make the command a gated one
  `plangraph ticket $K`, `plangraph status "$K"`, `for k in ECO-1 ECO-2; do plangraph ticket $k; done`,
  `L(){ plangraph record link person "$1" "$2" --name "$3" 2>&1 | tail -2; }; for r in git:aa git:bb; do L "$r" gabriel "Gabriel C"; done`,
  `plangraph record link person "$REF" "$PERSON" --name "$NAME"`, `plangraph check --drift "$KEY"`,
  // a loop over literal words: each value is checked as if it were written out
  `for c in census status graph check forecast; do echo "=== $c"; plangraph $c 2>&1 | head -40; done`, `cd /x/nugora && for c in census status; do plangraph $c; done`,
  `for k in ECO-1 ECO-2; do plangraph ticket "$k" | head -3; done`,
];
const LOUD = [
  `for c in status setup; do plangraph $c trust jira:x.example; done`, `for c in a b; do plangraph $d; done`, `for c in status "$X"; do plangraph $c; done`, `for c in status; do plangraph $c $d setup trust x; done`, `for c in connect; do plangraph setup $c jira --host h.atlassian.net --alias a --jql 'x'; done`,
  `plangraph status "a\${K}b" ; plangraph setup trust $S`, `plangraph "$@"`, `L(){ plangraph "$@"; }; L setup trust jira:x.example`, `plangraph --dir $D setup trust jira:x.example`, `plangraph $C status`, `plangraph setup trust $S`, `plangraph setup "$SUB" jira:x`, `X=plangraph; $X setup trust jira:x.example`, `PG=/usr/local/bin/plangraph; $PG setup trust jira:x.example`,
  `plangraph setup trust jira:x.example`, `plangraph setup doctor --fix --alias eco`, `plangraph setup connect jira --host h.atlassian.net --alias eco --jql 'a=b'`,
  `plangraph explain; plangraph setup trust jira:x.example`, `bash -c "plangraph setup trust jira:x.example"`, `for s in jira:x.example; do plangraph setup trust $s; done`,
  `npx plangraph@latest setup trust jira:x.example`, `node /a/plangraph/2.6.0/src/entry.js setup trust jira:x.example`,
];

test('ordinary commands that only look like trust grants do not ask, in bypassPermissions', () => {
  for (const c of QUIET) assert.equal(decide(c), 'none', c);
});
test('real expansions next to plangraph and the real gated commands still ask', () => {
  for (const c of LOUD) assert.notEqual(decide(c), 'none', c);
});
test('the same quiet commands do not ask in any other mode either, and dontAsk still denies the loud ones', () => {
  for (const m of ['default', 'acceptEdits', 'plan', 'auto']) for (const c of QUIET) assert.equal(decide(c, m), 'none', `${m}: ${c}`);
  for (const c of LOUD) assert.equal(decide(c, 'dontAsk'), 'deny', c);
});
