// The docs a second teammate reads must name only commands and scripts that exist, and every skill is model-invocable with its writing commands left to prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registry } from '../src/registry.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (p: string): string => fs.readFileSync(path.join(root, p), 'utf8');
const scripts = JSON.parse(read('package.json')).scripts as Record<string, string>;
const docs = ['docs/TEAM.md', 'README.md', 'CONTRIBUTING.md', 'SECURITY.md'];

/** The command word of every inline-code span or `$ ` shell line that starts with `plangraph `. */
export const commandsIn = (text: string): string[] =>
  [...text.matchAll(/(?:^\$ |`)plangraph ([a-z][a-z0-9-]*)/gm)].map((m) => m[1] as string);
const scriptsIn = (text: string): string[] => [...text.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)].map((m) => m[1] as string);

test('docs/TEAM.md exists and covers the second-teammate path', () => {
  const t = read('docs/TEAM.md');
  for (const needle of ['--scope project', 'plangraph check', 'plangraph maintain resolve', 'JIRA.md', '.gitattributes', 'plangraph.sqlite', 'vX.Y.Z', 'conflict']) {
    assert.ok(t.includes(needle), `TEAM.md does not mention ${needle}`);
  }
});

test('every `plangraph <command>` the docs name is a registered command', () => {
  let seen = 0;
  for (const f of docs) {
    for (const c of commandsIn(read(f))) {
      seen++;
      assert.ok(registry.has(c) || [...registry.keys()].some((k) => k.startsWith(`${c} `)), `${f} names \`plangraph ${c}\`, which is not a command`);
    }
  }
  assert.ok(seen >= 10, 'the scan found almost no commands: the regex is broken');
});

test('every `npm run <script>` the docs name is defined in package.json', () => {
  let seen = 0;
  for (const f of docs) for (const s of scriptsIn(read(f))) { seen++; assert.ok(Object.hasOwn(scripts, s), `${f} names npm run ${s}, which package.json does not define`); }
  assert.ok(seen >= 3);
});

test('the scans catch a misspelled command and script', () => {
  assert.ok(commandsIn('run `plangraph doctr --fix`').some((c) => !registry.has(c)));
  assert.ok(scriptsIn('`npm run typechek`').some((s) => !Object.hasOwn(scripts, s)));
});

test('README: the supported platforms (Windows included) and the Node box are in Requirements, before the table', () => {
  const t = read('README.md');
  const req = t.slice(t.indexOf('\n## Requirements'), t.indexOf('\n## Installation'));
  assert.ok(req.indexOf('Supported platforms: macOS, Linux and Windows') > 0 && req.indexOf('Supported platforms: macOS, Linux and Windows') < req.indexOf('| Requirement |'));
  assert.match(req, /Which Node, how to get it/);
  for (const w of ['nvm', 'fnm', '.node-version', '26.0']) assert.ok(req.includes(w), `Requirements lacks ${w}`);
});

test('SECURITY.md carries one honest response line and no timeline table', () => {
  const t = read('SECURITY.md');
  assert.match(t, /single maintainer/);
  assert.match(t, /private vulnerability reporting/i);
  assert.doesNotMatch(t, /\|\s*(days?|hours?)\s*\|/i);
});
test('SECURITY.md states the design limits of token redaction under "Limits you should know"', () => {
  const limits = read('SECURITY.md').split('## Limits you should know')[1]?.split(/\n## /)[0] ?? '';
  for (const re of [/Redaction of the Jira API token/, /case-changed piece of the token shorter than 16 characters/, /case-changed token shorter than 12 characters/, /case-changed derived form/, /percent-encoding or JSON escaping/]) assert.match(limits, re);
});

test('CHANGELOG: one [Unreleased] heading, then the entry of the current version', () => {
  const t = read('CHANGELOG.md');
  assert.equal(t.match(/^## \[Unreleased\]$/gm)?.length, 1);
  assert.match(t, /^### Added$/m);
  assert.match(t, new RegExp(`^## \\[${JSON.parse(read('package.json')).version.replace(/\./g, '\\.')}\\] - `, 'm'));
});

test('dependabot: labels, grouped updates, and no version ignored (every dependency follows the latest release)', () => {
  const t = read('.github/dependabot.yml');
  assert.match(t, /labels:\n\s+- dependencies/);
  assert.doesNotMatch(t, /^\s+ignore:/m);
  assert.match(t, /groups:/);
});

test('every skill is model-invocable (none sets disable-model-invocation); writes are gated by command prompts and the authorization block, not by hiding the skill', () => {
  const fm = (n: string): string => (/^---\n([\s\S]*?)\n---/.exec(read(`skills/${n}/SKILL.md`)) as RegExpExecArray)[1] as string;
  const names = fs.readdirSync(path.join(root, 'skills')).sort();
  assert.deepEqual(names, ['ask', 'plan', 'report', 'setup', 'work']);
  for (const n of names) assert.ok(!/disable-model-invocation/.test(fm(n)), `skills/${n} must stay model-invocable`);
  for (const n of names) for (const w of ['ingest', 'record', 'maintain schedule', 'maintain refresh', 'docs build', 'docs report', 'setup init', 'setup takeover', 'record repair']) assert.ok(!fm(n).includes(`plangraph ${w}`), `skills/${n} pre-approves plangraph ${w}`);
});
