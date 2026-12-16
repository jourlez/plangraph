// The pure parts of the docs source: which files are documents, their kind, title and headings, secret hints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { docFacts, docIds, docKindOf, isDocPath, secretHints } from '../lib/sources/docs/classify.ts';

test('isDocPath: markdown outside dependency folders; secret-named and control-character paths are not documents', () => {
  for (const p of ['README.md', 'docs/a/b.md', 'x/y.MDX', 'notes.markdown', 'CLAUDE.md', '.github/copilot-instructions.md', '.claude/skills/x/SKILL.md']) assert.ok(isDocPath(p), p);
  for (const p of ['node_modules/x/README.md', 'a/bin/doc.md', 'vendor/lib/README.md', 'main.ts', 'README', 'docs/diagram.png', '.env.md', 'a\nb.md', `${'a/'.repeat(300)}x.md`]) assert.ok(!isDocPath(p), p);
});
test('docKindOf: readme, agent instructions, adr, plan, spec, runbook, register, other', () => {
  const k = docKindOf;
  assert.deepEqual([k('README.md'), k('packages/ui/readme.md'), k('docs/README.md')], ['readme', 'readme', 'readme']);
  assert.deepEqual([k('CLAUDE.md'), k('a/AGENTS.md'), k('.github/copilot-instructions.md'), k('.claude/skills/x/SKILL.md'), k('GEMINI.md')], ['agent_instructions', 'agent_instructions', 'agent_instructions', 'agent_instructions', 'agent_instructions']);
  assert.deepEqual([k('docs/adr/0001-x.md'), k('docs/decisions/use-y.md'), k('adr-12-z.md')], ['adr', 'adr', 'adr']);
  assert.deepEqual([k('docs/superpowers/plans/2026-04-15-x.md'), k('plans/a.md')], ['plan', 'plan']);
  assert.deepEqual([k('docs/superpowers/specs/x-design.md'), k('rfcs/0001.md')], ['spec', 'spec']);
  assert.deepEqual([k('docs/runbook.md'), k('ops/runbooks/db.md'), k('docs/db-runbook.md')], ['runbook', 'runbook', 'runbook']);
  assert.deepEqual([k('docs/registry/items.md'), k('docs/register.md')], ['register', 'register']);
  assert.deepEqual([k('docs/setup.md'), k('CHANGELOG.md'), k('src/notes.md')], ['other', 'other', 'other']);
});
test('docFacts: title from front matter or the first level-1 heading, headings outside code fences', () => {
  const t = '---\ntitle: "Front title"\nstatus: x\n---\n\n# H1\n\n## Two\n\n```md\n# not a heading\n```\n\n~~~\n## nor this\n~~~\n\n### Three ###\n';
  assert.deepEqual(docFacts(t), { title: 'Front title', headings: ['H1', 'Two', 'Three'] });
  assert.deepEqual(docFacts('Intro\n\n# First\n# Second\n'), { title: 'First', headings: ['First', 'Second'] });
  assert.deepEqual(docFacts('no headings at all'), { headings: [] });
  assert.equal(docFacts(Array.from({ length: 300 }, (_, i) => `## h${i}`).join('\n')).headings.length, 100);
  assert.deepEqual(docFacts('# a\n', 0).headings, []);
});
test('docIds: repo id and path, only documents, sorted', () => {
  assert.deepEqual(docIds('r/x', ['b.md', 'a/c.txt', 'a.md', 'node_modules/z.md']), ['r/x:a.md', 'r/x:b.md']);
});
test('secretHints names the pattern, never the match', () => {
  const t = 'key -----BEGIN RSA PRIVATE' + ' KEY-----\nAccountKey=abcdefghijklmnopqrstuvwxyz0123==\nServer=x;Password=hunter2hunter2;\nAKIAABCDEFGHIJKLMNOP gh' + 'p_abcdefghijklmnopqrstuvwxyz0123 eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.SflKxwRJSMeKKF2QT4fwpM';
  const h = secretHints(t);
  assert.deepEqual(h, ['private key block', 'storage or service bus key', 'password in a connection string', 'cloud access key id', 'access token', 'json web token']);
  assert.ok(!JSON.stringify(h).includes('hunter2'));
  assert.deepEqual(secretHints('We rotate the password monthly. Password: see the vault. AKIA is a prefix.'), []);
});
