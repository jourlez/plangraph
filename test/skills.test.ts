// Skill hygiene (Task 19): descriptions, read-only tools, no write flags, untrusted sentence, no overlap with superpowers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { UNTRUSTED_NOTICE } from '../lib/sanitize.ts';

const root = path.resolve(import.meta.dirname, '..');
const names = fs.readdirSync(path.join(root, 'skills')).sort();
const load = (n: string) => {
  const t = fs.readFileSync(path.join(root, 'skills', n, 'SKILL.md'), 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(t); assert.ok(m, `${n}: front matter`);
  const fm: Record<string, string> = {}; for (const l of m[1].split('\n')) { const i = l.indexOf(':'); if (i > 0) fm[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  return { fm, body: m[2], text: t };
};
const S = Object.fromEntries(names.map((n) => [n, load(n)]));

test('the five skills exist, and no review, planning or agent files overlap superpowers', () => {
  assert.deepEqual(names, ['ask', 'plan', 'report', 'setup', 'work']);
  assert.ok(!fs.existsSync(path.join(root, 'agents', 'plan-reviewer.md')));
  for (const n of names) assert.ok(!/review|tdd|debug|writing-plans/i.test(n), `${n}: name overlaps superpowers`);
});

test('every skill has a name matching its directory and a description of at most 1024 characters', () => {
  for (const n of names) { assert.equal(S[n].fm.name, n); const d = S[n].fm.description || ''; assert.ok(d.length > 20 && d.length <= 1024, `${n}: ${d.length}`); }
});

test('descriptions begin with a capitalised verb and contain a Use when clause', () => {
  for (const n of names) {
    const d = S[n].fm.description; const w = d.split(' ')[0];
    assert.match(w, /^[A-Z][a-z]+$/, `${n}: first word "${w}"`);
    assert.ok(!/^(The|This|A|An|Use|Skill)$/.test(w), `${n}: not a verb phrase`);
    assert.match(d, /\bUse when\b/, `${n}: Use when`);
  }
});

test('allowed-tools are plangraph read patterns in the new grammar (the append-only flow writers only in work), never a write flag', () => {
  for (const n of names) {
    const at = S[n].fm['allowed-tools']; assert.ok(at, n);
    for (const it of at.split(/\s*,\s*/).filter((x) => x.startsWith('Bash'))) {
      assert.match(it, /^Bash\(plangraph [a-z]+(?: [a-z]+)?:\*\)$/, `${n}: ${it}`);
      if (n === 'work' && it === 'Bash(plangraph maintain build:*)') continue; // deliberate: the work loop rebuilds the derived index after each flow state change; it writes only the cache
      assert.ok(!/write|migrate|init|takeover|build|schedule|fingerprints|learning|ingest|record|maintain|apply|report/.test(it), `${n}: ${it} can write`);
    }
  }
});

test('no skill passes --run-checks, and no skill runs a --write command itself', () => {
  for (const n of names) {
    assert.ok(!S[n].text.includes('--run-checks'), n);
    assert.ok(!/--write/.test(S[n].fm['allowed-tools']), n);
  }
  assert.match(S.ask.body, /never runs a command with `--write`/);
  assert.match(S.ask.body, /Never run `plangraph record repair` from this skill/);
  assert.match(S.plan.body, /never run it without the yes in this conversation/i);
});

test('every skill carries the untrusted-data sentence', () => {
  for (const n of names) assert.ok(S[n].body.includes(UNTRUSTED_NOTICE), n);
});

test('report proposes publishing and sends nothing; it names only commands that exist', () => {
  const b = S.report.body.replace(/\s+/g, ' ');
  assert.match(b, /never automatic/i); assert.match(b, /this skill never sends/i); assert.match(b, /propose `plangraph docs report` to the owner/);
  assert.match(b, /only after a yes/i);
  assert.ok(!/docs report|docs build/.test(S.report.fm['allowed-tools']), 'docs report and docs build write files: never in allowed-tools');
});

test('connector globs are named only where a skill reads Jira, and never a write tool', () => {
  for (const n of names) {
    assert.ok(!/--write/.test(S[n].fm['allowed-tools']), `${n}: --write in allowed-tools`);
    assert.ok(!/\.wolf/.test(S[n].fm['allowed-tools']), `${n}: .wolf in allowed-tools`);
    for (const g of S[n].fm['allowed-tools'].split(/\s*,\s*/).filter((x) => x.startsWith('mcp__'))) assert.match(g, /__(getJiraIssue|searchJiraIssuesUsingJql)$/, `${n}: ${g}`);
  }
  for (const n of ['report', 'work', 'ask']) assert.ok(!/mcp__/.test(S[n].fm['allowed-tools']), `${n}: reads no connector`);
});
