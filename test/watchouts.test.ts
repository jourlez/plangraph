// Watch-outs: warning sections are split from the stored text of a document at read time, and a document is linked to the repositories and resources it names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isWatchDoc, warningBullets } from '../lib/history/warnings.ts';
import { mentionMatcher } from '../lib/history/mentions.ts';

const DOC = [
  '# Orders', '', 'Intro never read.', '',
  '## Known landmines', '', 'Read these first:', '',
  '- **Cache**: the price cache is not cleared on deploy.', '  Clear it by hand.', '- The nightly job runs twice in March.', '',
  '### Database', '', '1. Never rename a procedure parameter.', '',
  '## Build', '', '- Run the build.', '- **Gotcha:** the build needs a clean folder first.', '', '```', '## Gotchas', '- not a warning, it is code', '```', '',
  '## Traps', '', 'Two clones of one repository share one lock file.', '',
  '| Job | Risk |', '|---|---|', '| mailer | sends twice on retry |', '',
].join('\n');

test('warningBullets: the list items, paragraphs and table rows under a warning heading, with its subsections, and marked lines elsewhere', () => {
  assert.deepEqual(warningBullets(DOC).map((b) => [b.heading, b.text]), [
    ['Known landmines', 'Cache: the price cache is not cleared on deploy. Clear it by hand.'],
    ['Known landmines', 'The nightly job runs twice in March.'],
    ['Known landmines / Database', 'Never rename a procedure parameter.'],
    ['Build', 'Gotcha: the build needs a clean folder first.'],
    ['Traps', 'Two clones of one repository share one lock file.'],
    ['Traps', 'mailer | sends twice on retry'],
  ]);
});

test('warningBullets: a document with no warning has none, and a long or hostile text stays linear and capped', () => {
  assert.deepEqual(warningBullets('# A\n\n## Build\n\n- run it\n'), []);
  const long = warningBullets(`## Gotchas\n\n- ${'x '.repeat(5000)}\n`);
  assert.equal(long.length, 1);
  assert.ok((long[0] as { text: string }).text.length <= 220);
  const t0 = Date.now();
  warningBullets(`## Gotchas\n\n${'*'.repeat(200_000)}\n${' '.repeat(200_000)}x\n${'|-'.repeat(100_000)}\n`);
  assert.ok(Date.now() - t0 < 3000);
});

test('isWatchDoc: instruction files, readmes, runbooks and the configured extra files; never a plan, a spec or a skill', () => {
  const ok = (doc_kind: string, path: string, repo = 'local/a'): boolean => isWatchDoc({ doc_kind, path, repo });
  assert.equal(ok('agent_instructions', 'CLAUDE.md'), true);
  assert.equal(ok('agent_instructions', '.github/copilot-instructions.md'), true);
  assert.equal(ok('agent_instructions', '.claude/skills/x/SKILL.md'), false);
  assert.equal(ok('agent_instructions', '.agents/skills/x/AGENTS.md'), false);
  assert.equal(ok('readme', 'skills/x/README.md'), false);
  assert.equal(ok('readme', 'README.md'), true);
  assert.equal(ok('runbook', 'docs/runbooks/a.md'), true);
  assert.equal(ok('plan', 'docs/plans/a.md'), false);
  assert.equal(ok('other', 'docs/a.md'), false);
  assert.equal(ok('other', 'map.md', 'local/files'), true);
});

test('mentionMatcher: a distinctive name in prose, a plain one only in code marks, a shared name never', () => {
  const m = mentionMatcher(
    [{ id: 'r/Acme.Orders.Api', name: 'Acme.Orders.Api' }, { id: 'r/web-shop', name: 'web-shop' }, { id: 'r/CRM', name: 'CRM' }, { id: 'r/a/twin-app', name: 'twin-app' }, { id: 'r/b/twin-app', name: 'twin-app' }],
    [{ id: 'az:1/prod-orders-api', name: 'prod-orders-api', type: 'Microsoft.Web/sites' }, { id: 'az:1/ai-prod-orders-api', name: 'prod-orders-api', type: 'Microsoft.Insights/components' }, { id: 'az:1/master', name: 'master', type: 'Microsoft.Sql/servers/databases' }],
  );
  const ids = (t: string): string[] => [...m(t)].sort();
  assert.deepEqual(ids('Deploy Web-Shop before prod-orders-api.'), ['az:1/prod-orders-api', 'r/web-shop']);
  assert.deepEqual(ids('the Orders.Api and the CRM team, branch master, twin-app'), ['r/Acme.Orders.Api']);
  assert.deepEqual(ids('edit `CRM` or `Acme/CRM`, not `/api/CRM`'), ['r/CRM']);
  assert.deepEqual(ids('acme/web-shop/README'), ['r/web-shop']);
});
