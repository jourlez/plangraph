// Secrets are removed before they are stored: the rules, the row redactor, the history writer, plangraph check and maintain scrub. Every fake value is built
// at run time, so no scanner finds a literal in this file.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { keepRemoved, redactRow, redactRows, redactText } from '../lib/secrets/redact.ts';
import { RULES } from '../lib/secrets/rules.ts';
import { pullRequestCuts } from '../lib/sources/ado/cuts.ts';
import { DEFAULT_CAPS, DEFAULT_KEYS, mapPullRequest } from '../lib/sources/ado/map.ts';
import { checkHistory } from '../lib/history/check.ts';
import { contentHash, shardText } from '../lib/history/envelope.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { git, made, run, tmp } from './helpers/cli-fixture.ts';
import { SEEN } from './helpers/history-gen.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const mix = (n: number, abc = 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xYz'): string => Array.from({ length: n }, (_, i) => abc[(i * 7 + 3) % abc.length]).join('');
const PW = `Tr0ub4${'dor'}&3x!`;
/** rule -> a text that holds a fake value of it, and the value. */
const PLANTED: ReadonlyArray<readonly [string, string, string]> = [
  ['private key', `-----BEGIN RSA ${'PRIVATE'} KEY-----\n${mix(64)}\n${mix(64)}\n-----END RSA ${'PRIVATE'} KEY-----`, `${mix(64)}\n${mix(64)}`],
  ['private key', `key: -----BEGIN ${'PRIVATE'} KEY-----\\n${mix(64)}`, mix(64)],
  ['storage or bus key', `DefaultEndpointsProtocol=https;AccountName=a;AccountKey=${mix(86)}==;x`, mix(86)],
  ['shared access signature', `https://a.blob.example.net/c/f?sv=1&se=2&sig=${mix(43)}%3D`, mix(43)],
  ['connection password', `Server=db;User ID=app;Password=${PW};Encrypt=true`, PW],
  ['connection password', `Data Source=x;Pwd="two words ${PW}"`, `two words ${PW}`],
  ['connection password', `export DB_PASSWORD=abc123${'xyz789'}`, `abc123${'xyz789'}`],
  ['address password', `postgres://app:${'s3cr3tpw'}@db.example.com/x`, 's3cr3tpw'],
  ['key in web address', `https://f.example.net/api/x?code=${mix(52)}==&a=1`, mix(52)],
  ['key in web address', `GET /hook?a=1&token=${mix(8)}-${mix(4)}-${mix(20)}`, mix(20)],
  ['authorization header', `Authorization: Bearer ${mix(40)}`, mix(40)],
  ['json web token', `t ${'ey'}J${mix(20)}.${'ey'}J${mix(20)}.${mix(20)}`, mix(20)],
  ['github token', `use gh${'p_'}${mix(36)} now`, mix(36)],
  ['gitlab token', `gl${'pat-'}${mix(20)}`, mix(20)],
  ['slack token', `xo${'xb-'}1234567890-${mix(16)}`, mix(16)],
  ['atlassian token', `AT${'ATT3'}${mix(60)}`, mix(60)],
  ['azure devops token', `pat ${mix(76, 'aB3dE5fG7hJ9kL1mN2pQ4rS6')}AZ${'DO'}${'a1B2'}`, mix(76, 'aB3dE5fG7hJ9kL1mN2pQ4rS6')],
  ['entra client secret', `secret abc8${'Q~'}${mix(32)} end`, mix(32)],
  ['cloud access key', `AK${'IA'}ABCDEFGHIJKLMNOP`, 'ABCDEFGHIJKLMNOP'],
  ['google api key', `AI${'za'}${mix(35)}`, mix(35)],
  ['payment key', `sk_${'live_'}${mix(30)}`, mix(30)],
  ['mail api key', `S${'G.'}${mix(22)}.${mix(43)}`, mix(43)],
  ['ai api key', `s${'k-ant-'}${mix(48)}`, mix(48)],
  ['package token', `np${'m_'}${mix(36)}`, mix(36)],
  ['password in a table', `| Account | Password |\n|---|---|\n| qa | \`${PW}\` |`, PW],
  ['password in a table', `| Env | User | Pass |\n| :-- | --- | --- |\n| uat | app | letters4and5digits |`, 'letters4and5digits'],
  ['password in a table', `| Setting | Value |\n|---|---|\n| **SQL password** | ${PW} |`, PW],
  ['password in a table', `|Client secret|Where|\n|---|---|\n|${PW}|vault|`, PW],
  ['password on a command line', `sqlcmd -S db -U app -P '${PW}' -Q "select 1"`, PW],
  ['password on a command line', `tool login --password abc123${'xyz789'} --yes`, `abc123${'xyz789'}`],
  ['password on a command line', `curl -u admin:${PW} https://x.example.net`, PW],
  ['password on a command line', `ConvertTo-SecureString "${PW}" -AsPlainText`, PW],
  ['password typed by a script', `await page.getByLabel("Password").fill("${PW}");`, PW],
  ['password in a literal', `await login({ email: "a@b.example", password: "hunter${'22'}" });`, `hunter${'22'}`],
  ['password in a literal', `"Pwd": 'abc${'12345'}'`, `abc${'12345'}`],
  ['password in a literal', `send {\\"password\\":\\"abc${'1234'}\\"} now`, `abc${'1234'}`],
  ['user and password pair', `sign in as \`app-admin\` / \`${PW}\``, PW],
  ['password or key', `the password is ${PW} for QA`, PW],
  ['password or key', `log in with the password \`${PW}\``, PW],
  ['password or key', `{"clientSecret": "${PW}"}`, PW],
];
const KEPT: readonly string[] = [
  'Password: see the vault. We rotate the password monthly.',
  'Server=x;Password=<your password>;', 'Server=x;Password={{DB_PASSWORD}};', 'Server=x;Password=***;', 'Password=$env:DB_PASSWORD', 'WHERE Password=@Password;', 'Server=x;Password=password;',
  'const password = user.Password1;', 'token: config.getToken()', 'password: this.form.value.password',
  `-----BEG${'IN'} PRIVATE KEY----- is how such a file starts`, 'postgres://user:password@localhost/db', 'https://user:<token>@example.com/x',
  'Authorization: Bearer <token>', `AK${'IA'}IOSFODNN7EXAMPLE`, 'pre-pass: `reviews/qa-reports/PR-2026-09-01.md`', 'token: /app.example.net/a/b?v=1&mode=Full',
  'https://x.example.net/a?code=en-US&token=next', '?key=customer-orders-by-date-descending', '?code={code}&token=<token>',
  'sig=short', 'the secret is out', '| Secret name | Where |\n|---|---|\n| prod-sql-password2 | vault |', '| Password | Note |\n|---|---|\n| (see vault) | rotate |\n| DB_PASSWORD_2 | env |\n| 2026-10-01 | date |', '| Token | Use |\n|---|---|\n| access_token2 | api |',
  `pass${'word'}: "required"`, `pass${'word'}: "min8chars.length"`, 'passwordPolicy: "strict"', `pass${'word'}: "\\S{8,}"`, 'type: "password", name: "pass"',
  'docker run -p 8080:80 img', 'psql -P pager=off', 'run -p packages/app2/src', 'login --password $PASSWORD', 'login --password-stdin', 'getByLabel("Password").fill(process.env.PW)', '`user-admin` / `user-reader`', '| Token | Use |\n|---|---|\n| Reads the API, then Caches 2 | x |', 'curl -u svc:$TOKEN_Aa1 x', 'tool --password dir/$Name9x', 'the password `mustChangePassword` flag', 'the secret `kv-app-prod` holds it', 'apiKey: string;', 'AccountKey=<key>',
];

test('every rule has a planted case, the value is gone and the marker names the rule; a second pass changes nothing', () => {
  assert.deepEqual([...new Set(PLANTED.map((p) => p[0]))].sort(), [...new Set(RULES.map((r) => r.name))].sort());
  for (const [rule, text, value] of PLANTED) {
    const r = redactText(text);
    assert.ok(r.rules.length > 0, `${rule}: nothing found`);
    assert.ok(!r.text.includes(value), `${rule}: the value is still there`);
    assert.ok(r.text.includes(`[secret removed: ${r.rules[0]}]`), rule);
    assert.ok(r.rules.includes(rule), `${rule}: found as ${r.rules.join(', ')}`);
    assert.deepEqual(redactText(r.text), { text: r.text, rules: [] }, `${rule}: not stable`);
  }
});

test('placeholders, code, prose and examples are left as written', () => {
  for (const t of KEPT) assert.deepEqual(redactText(t), { text: t, rules: [] }, t);
});

test('a large text with many headers and no key is scanned in linear time', () => {
  const t = `-----BEGIN ${'PRIVATE'} KEY-----`.repeat(20_000) + 'password: '.repeat(20_000) + 'Password='.repeat(20_000);
  const at = Date.now(); redactText(t); assert.ok(Date.now() - at < 5000);
});

test('redactRow: every text field at any depth, never an id, and the same object when there is nothing', () => {
  const clean = { id: 'jira:A-1', kind: 'work_item', summary: 'fine' };
  assert.equal(redactRow('work_item', clean).row, clean);
  const r = redactRow('work_item_detail', { id: 'jira:A-1', comments: [{ id: 'c1', body: `the password is ${PW}` }], description: null });
  assert.deepEqual(r.findings, [{ kind: 'work_item_detail', id: 'jira:A-1', field: 'comments.body', rule: 'password or key' }]);
  assert.ok(!JSON.stringify(r).includes(PW));
});

const person = (name: string): Record<string, unknown> => ({ v: 1, kind: 'person', id: 'person:p1', src: { system: 'plangraph' }, display_name: name, aliases: [] });
const SHARD = 'history/person/all.jsonl';

test('the history writer stores no secret, and a second load of the same source changes nothing', () => {
  const d = tmp(), rows = [person(`Server=x;Password=${PW};`)];
  assert.equal(writeHistoryRows(d, 'person', rows as never, { seen: SEEN }).added, 1);
  const first = fs.readFileSync(path.join(d, SHARD), 'utf8');
  assert.ok(!first.includes(PW) && first.includes('[secret removed: connection password]'));
  assert.deepEqual([writeHistoryRows(d, 'person', rows as never, { seen: '2027-01-02T00:00:00Z' }).unchanged, fs.readFileSync(path.join(d, SHARD), 'utf8')], [1, first]);
  assert.deepEqual(checkHistory(d), []);
});

/** A graph as an older version wrote it: a secret in a history row, in a cache and in the plan text. */
async function dirty(): Promise<{ root: string; graph: string }> {
  const root = tmp();
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main'); fs.writeFileSync(path.join(root, 'a.txt'), 'x\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'x');
  const init = await run(root, ['setup', 'init']);
  assert.equal(init.code, 0, [...init.out, ...init.err].join('\n'));
  const graph = path.join(root, '.plangraph');
  const body = { ...person(`Server=x;Password=${PW};`), first_seen: SEEN, seen: SEEN };
  fs.mkdirSync(path.join(graph, 'history/person'), { recursive: true });
  fs.writeFileSync(path.join(graph, SHARD), shardText([{ ...body, h: contentHash(body) }]));
  fs.mkdirSync(path.join(graph, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(graph, 'cache/notes.jsonl'), `${JSON.stringify({ title: `the password is ${PW}` })}\n`);
  const built = await run(root, ['maintain', 'build']);
  assert.equal(built.code, 0, [...built.out, ...built.err].join('\n'));
  return { root, graph };
}
const holds = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && fs.readFileSync(path.join(e.parentPath, e.name)).includes(PW)).map((e) => e.name).sort();

test('plangraph check names a row that holds a secret, without printing it', async () => {
  const { root, graph } = await dirty();
  assert.deepEqual(checkHistory(graph).map((v) => [v.code, v.path, v.line]), [['SECRET_IN_HISTORY', SHARD, 1]]);
  const r = await run(root, ['check']);
  assert.notEqual(r.code, 0);
  assert.ok(![...r.out, ...r.err].join('\n').includes(PW));
});

test('maintain scrub: a dry run writes nothing and names rule and row; --write leaves no copy in the history, the caches or the index', async () => {
  const { root, graph } = await dirty();
  const before = holds(graph);
  assert.ok(before.includes('all.jsonl') && before.includes('notes.jsonl') && before.includes('plangraph.sqlite'), before.join(' '));
  const dry = await run(root, ['maintain', 'scrub']);
  const said = [...dry.out, ...dry.err].join('\n');
  assert.equal(dry.code, 0, said);
  assert.match(said, /connection password: person person:p1/);
  assert.match(said, /nothing written/);
  assert.ok(!said.includes(PW));
  assert.deepEqual(holds(graph), before);
  const done = await run(root, ['maintain', 'scrub', '--write']);
  assert.equal(done.code, 0, [...done.out, ...done.err].join('\n'));
  assert.deepEqual(holds(graph), []);
  assert.deepEqual(checkHistory(graph), []);
  assert.equal((await run(root, ['check'])).code, 0);
  assert.match((await run(root, ['maintain', 'scrub'])).out.join('\n'), /no secret/);
});

test('issue text, a Jira snapshot and the observation cache are written without the secret', async () => {
  const { root } = await dirty();
  const issue = { key: 'ABC-1', fields: { summary: `the password is ${PW}`, description: `Server=x;Password=${PW};`, status: { name: 'To Do' }, updated: '2026-11-20T10:00:00.000+0000' } };
  fs.writeFileSync(path.join(root, 'one.json'), JSON.stringify(issue));
  for (const args of [['ingest', 'jira', 'text', 'ABC-1', '--out', 'out', '--from-json', 'one.json'], ['ingest', 'jira', 'import', 'one.json', '--out', 'out/snap.jsonl'], ['ingest', 'saved', '--sys', 'jira', 'one.json', '--tenant', 'acme']]) {
    const r = await run(root, args);
    assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  }
  assert.deepEqual(holds(path.join(root, 'out')), []);
  const cache = fs.readFileSync(path.join(root, '.plangraph/cache/jira.jsonl'), 'utf8');
  assert.ok(cache.includes('[secret removed: password or key]') && !cache.includes(PW), cache);
});

test('a value identified in one place is removed everywhere it is repeated: in the row, in the batch, and later in the same run', () => {
  const again = `Zq9${'vLm'}#2Rt`;
  const rows = [{ id: 'jira:A-1', summary: `login with ${again} today`, description: 'x' }, { id: 'jira:A-2', description: `Server=x;Password=${again};` }];
  const known = new Map<string, string>();
  const r = redactRows('work_item', rows, known);
  assert.ok(!JSON.stringify(r.rows).includes(again));
  assert.equal(r.findings.length, 2);
  assert.ok(!redactRows('work_item', [{ id: 'jira:A-3', summary: `(${again})` }], known).rows.some((x) => JSON.stringify(x).includes(again)));
  // part of a longer word is another value, and a plain word is not followed: it is also a name
  assert.equal(redactRows('work_item', [{ id: 'jira:A-4', summary: `x${again}9` }], known).findings.length, 0);
  const word = redactRows('work_item', [{ id: 'jira:B-1', a: 'postgres://app:bluewhale@db.example.com/x', b: 'the bluewhale service' }]);
  assert.equal((word.rows[0] as { b: string }).b, 'the bluewhale service');
});

test('a word followed by digits, used as a password, is followed too', () => {
  const r = redactRows('work_item', [{ id: 'jira:C-1', a: `password: "sunflower${'987'}"`, b: `then sunflower${'987'} again` }]);
  assert.ok(!JSON.stringify(r.rows).includes(`sunflower${'987'}`));
});

test('reading the source again does not put back a removed value that stands without its context', () => {
  const d = tmp(), bare = `Wp7${'kQz'}!4Mn`, rows = [person(`use ${bare} here`)];
  writeHistoryRows(d, 'person', rows as never, { seen: SEEN });
  const stored = { ...person('use [secret removed: password or key] here'), first_seen: SEEN, seen: SEEN };
  fs.writeFileSync(path.join(d, SHARD), shardText([{ ...stored, h: contentHash(stored) }])); // what maintain scrub leaves
  const res = writeHistoryRows(d, 'person', rows as never, { seen: '2027-01-02T00:00:00Z' });
  assert.equal(res.unchanged, 1);
  assert.ok(!fs.readFileSync(path.join(d, SHARD), 'utf8').includes(bare));
  assert.equal(writeHistoryRows(d, 'person', [person('a new name')] as never, { seen: '2027-01-03T00:00:00Z' }).changed, 1);
});

test('maintain scrub follows a value from the row that identifies it into rows and caches that only repeat it', async () => {
  const { root, graph } = await dirty();
  fs.writeFileSync(path.join(graph, 'cache/later.jsonl'), `${JSON.stringify({ title: `try ${PW} again` })}\n`);
  assert.equal((await run(root, ['maintain', 'scrub', '--write'])).code, 0);
  assert.deepEqual(holds(graph), []);
});

test('a table with a very long ruler or a very long run of blanks in a cell is read in linear time', () => {
  const blank = ' '.repeat(200_000), t = `| a | b |\n${'-'.repeat(200_000)}x\n| x${blank}y | z |\n|---|---|\n| x${blank}y | z |`;
  assert.deepEqual(redactText(t), { text: t, rules: [] });
});

test('a pull request comment and description are cleared before they are cut, so no half of a secret is kept and the cut is still listed', () => {
  const token = `gh${'p_'}${mix(36)}`, caps = { ...DEFAULT_CAPS, commentChars: 60, descriptionChars: 60 };
  const text = `${'a '.repeat(15)}${token} ${'b'.repeat(80)}`; // the cut of 60 falls inside the token
  const r = mapPullRequest({ org: 'o', project: 'p', repoName: 'r', pr: { pullRequestId: 1, title: 't', creationDate: '2026-11-20T10:00:00Z', status: 'active', description: text }, threads: [{ id: 1, comments: [{ id: 1, commentType: 'text', content: text }] }], commits: [], links: [], person: () => undefined, keys: DEFAULT_KEYS, caps } as never);
  assert.ok(r);
  assert.ok(!JSON.stringify(r.pr).includes(token.slice(0, 12)), JSON.stringify(r.pr));
  const cut = pullRequestCuts('azure-devops/o/p/r', [r.pr], caps);
  assert.match(cut?.text ?? '', /comment text cut at 60 characters \(1\): #1.*description cut at 60 characters \(1\): #1/);
});

test('maintain scrub prints its summary first, and a long list is cut without losing it', async () => {
  const { root, graph } = await dirty();
  fs.writeFileSync(path.join(graph, 'cache/many.jsonl'), Array.from({ length: 60 }, (_, i) => JSON.stringify({ title: `Server=x;Password=${PW}${i};` })).join('\n'));
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(graph, `cache/c${i}.jsonl`), `${JSON.stringify({ title: `Server=x;Password=${PW};` })}\n`);
  const r = await run(root, ['maintain', 'scrub']), said = r.out.join('\n');
  assert.match(said.split('\n')[0] ?? '', /^scrub: \d+ secret\(s\) in 63 file\(s\); nothing written/);
  assert.match(said, /\n\.\.\. \d+ more \(-v prints all\)$/);
  assert.ok(said.split('\n').length <= 40 && !said.includes(PW), said);
});

test('check keeps its verdict in the lines it prints when many stored rows hold a secret', async () => {
  const { root, graph } = await dirty();
  fs.mkdirSync(path.join(graph, 'history/package'), { recursive: true });
  for (let i = 0; i < 60; i++) {
    const body = { v: 1, kind: 'package', id: `npm${i}:a`, src: { system: 'plangraph' }, ecosystem: `npm${i}`, name: 'a', feed: `Server=x;Password=${PW};`, first_seen: SEEN, seen: SEEN };
    fs.writeFileSync(path.join(graph, `history/package/npm${i}.jsonl`), shardText([{ ...body, h: contentHash(body) }]));
  }
  assert.equal((await run(root, ['maintain', 'build'])).code, 0);
  const r = await run(root, ['check']), said = r.out.join('\n'), lines = said.split('\n');
  assert.ok(lines.length <= 40 && !said.includes(PW), said);
  assert.match(said, /SECRET_IN_HISTORY/);
  assert.match(said, /\n\.\.\. \d+ more above the summary \(plangraph check -v lists them\)\nscheduled \d+ of \d+ tickets/);
  const all = (await run(root, ['check', '-v'])).out.join('\n');
  assert.equal(all.match(/SECRET_IN_HISTORY/g)?.length, 61, all);
});

const cutCaps = { ...DEFAULT_CAPS, commentChars: 60, descriptionChars: 60 };
const PR_ID = 'azure-devops/o/p/r#1';

test('maintain scrub keeps a cut pull request comment and description listed as cut', async () => {
  const { root, graph } = await dirty();
  fs.writeFileSync(path.join(graph, 'config.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(graph, 'config.json'), 'utf8')), sources: { ado: { org: 'o', caps: { comment_chars: 60, description_chars: 60 } } } }));
  // as an older version stored it: cut at 60 characters with the secret in the kept part
  const long = mix(40), text = `Server=x;Password=${long}; ${'b'.repeat(80)}`.slice(0, 60);
  const read = mapPullRequest({ org: 'o', project: 'p', repoName: 'r', pr: { pullRequestId: 1, title: 't', creationDate: '2026-11-20T10:00:00Z', status: 'active', description: 'x' }, threads: [{ id: 1, comments: [{ id: 1, commentType: 'text', content: 'x' }] }], commits: [], links: [], person: () => undefined, keys: DEFAULT_KEYS, caps: cutCaps } as never);
  assert.ok(read);
  const body = { ...JSON.parse(JSON.stringify(read.pr)), v: 1, id: PR_ID, repo: 'azure-devops/o/p/r', description: text, threads: [{ id: 1, comments: [{ id: 1, body: text }] }], first_seen: SEEN, seen: SEEN };
  const file = path.join(graph, 'history/pull_request/azure-devops-o-p-r/0.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, shardText([{ ...body, h: contentHash(body) }]));
  const done = await run(root, ['maintain', 'scrub', '--write']);
  assert.equal(done.code, 0, [...done.out, ...done.err].join('\n'));
  const row = JSON.parse(fs.readFileSync(file, 'utf8')) as { description: string };
  assert.ok(row.description.length < 60 && !row.description.includes(long), row.description);
  assert.match(pullRequestCuts('azure-devops/o/p/r', [row as never], cutCaps)?.text ?? '', /comment text cut at 60 characters \(1\): #1.*description cut at 60 characters \(1\): #1/);
});

test('a comment cut when it was read stays listed when a value identified later shortens it', () => {
  const later = mix(45), text = `use ${later} then ${'b'.repeat(80)}`;
  const r = mapPullRequest({ org: 'o', project: 'p', repoName: 'r', pr: { pullRequestId: 1, title: 't', creationDate: '2026-11-20T10:00:00Z', status: 'active', description: text }, threads: [{ id: 1, comments: [{ id: 1, commentType: 'text', content: text }] }], commits: [], links: [], person: () => undefined, keys: DEFAULT_KEYS, caps: cutCaps } as never);
  assert.ok(r);
  const [row] = redactRows('pull_request', [r.pr as unknown as Record<string, unknown>], new Map([[later, 'password or key']])).rows;
  assert.ok((row as { description: string }).description.length < 60);
  assert.match(pullRequestCuts('azure-devops/o/p/r', [row as never], cutCaps)?.text ?? '', /comment text cut at 60 characters \(1\): #1.*description cut at 60 characters \(1\): #1/);
});

test('an edit where a removed value stood is stored: the marker does not stay over ordinary words', () => {
  const marked = 'use [secret removed: password or key] here';
  const edits = ['use vault here', 'use the vault, ask! here', 'use see ticket 42 for the Value here', 'use changeme here'];
  for (const edit of edits) {
    const d = tmp(), stored = { ...person(marked), first_seen: SEEN, seen: SEEN };
    fs.mkdirSync(path.join(d, 'history/person'), { recursive: true });
    fs.writeFileSync(path.join(d, SHARD), shardText([{ ...stored, h: contentHash(stored) }]));
    assert.equal(writeHistoryRows(d, 'person', [person(edit)] as never, { seen: '2027-01-02T00:00:00Z' }).changed, 1, edit);
    assert.ok(fs.readFileSync(path.join(d, SHARD), 'utf8').includes(edit), edit);
  }
  // a value that could only be a secret, with blanks or without, still does not come back
  for (const value of [`two words Wp7${'kQz'}!4Mn`, `Blue Whale 20${'24'}!`]) assert.equal(keepRemoved(marked, `use ${value} here`), marked, value);
});

test('maintain scrub rewrites a cache file larger than 64 MiB line by line', async () => {
  const { root, graph } = await dirty();
  const filler = `${JSON.stringify({ title: 'x'.repeat(1 << 16) })}\n`, count = 1100, file = path.join(graph, 'cache/big.jsonl');
  fs.writeFileSync(file, `${filler.repeat(count)}${JSON.stringify({ title: `Server=x;Password=${PW};` })}\n`);
  assert.ok(fs.statSync(file).size > 64 * 1024 * 1024);
  const dry = await run(root, ['maintain', 'scrub']);
  assert.equal(dry.code, 0, [...dry.out, ...dry.err].join('\n'));
  assert.match(dry.out.join('\n'), /cache cache\/big\.jsonl/);
  const done = await run(root, ['maintain', 'scrub', '--write']);
  assert.equal(done.code, 0, [...done.out, ...done.err].join('\n'));
  const after = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(after.length, count + 2);
  assert.ok(after[0] === filler.slice(0, -1) && !(after[count] as string).includes(PW) && after[count + 1] === '');
  assert.deepEqual(fs.readdirSync(path.join(graph, 'cache')).filter((n) => n.includes('tmp-')), []);
});

test('maintain scrub still says what it removed when the index cannot be rebuilt', async () => {
  const { root, graph } = await dirty();
  const row = `${JSON.stringify({ title: 'x'.repeat(1 << 16) })}\n`;
  fs.writeFileSync(path.join(graph, 'cache/jira.jsonl'), `${row.repeat(1100)}${JSON.stringify({ title: `Server=x;Password=${PW};` })}\n`); // a file the build refuses for its size
  const r = await run(root, ['maintain', 'scrub', '--write']), said = [...r.out, ...r.err].join('\n');
  assert.match(said, /scrub: \d+ secret\(s\) removed from \d+ file\(s\)/);
  assert.match(said, /the index was not rebuilt/);
  assert.equal(r.code, 1, said);
  assert.ok(!fs.readFileSync(path.join(graph, 'cache/jira.jsonl'), 'utf8').includes(PW));
});
