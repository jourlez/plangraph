// A Jira answer that is about the input (404 no such issue, 400 bad request) is a data error (exit 2), not "environment missing" (exit 3);
// credentials, trust and network problems stay exit 3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContext } from '../src/context.ts';
import { main } from '../src/cli.ts';
import { JiraError } from '../lib/jira.ts';
import { jiraErrors } from '../src/commands/shared.ts';
import type { ContextOptions } from '../src/context.ts';
import type { TrackerProvider } from '../lib/tracker.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const repo = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jtnf-'))); made.push(d); fs.mkdirSync(path.join(d, '.git')); fs.mkdirSync(path.join(d, '.plangraph')); fs.writeFileSync(path.join(d, '.plangraph', 'config.json'), '{}'); return d; };
const cfgDir = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jtnf-cfg-')); made.push(d); return d; };
const io = () => { const out: string[] = []; return { out, io: { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`), raw: (t: string) => out.push(t) } }; };
const failing = (e: JiraError): ((o: ContextOptions) => ReturnType<typeof makeContext>) => (o) => makeContext({ ...o, tracker: { kind: 'fake', fetchIssueText: async () => { throw e; } } as unknown as TrackerProvider });

test('ingest jira text for an issue Jira does not know exits 2 and names the key', async () => {
  const d = repo(), o = io();
  const code = await main(['ingest', 'jira', 'text', 'NOPE-1', '--out', path.join(d, 'out')], { io: o.io, env: { PLANGRAPH_CONFIG_DIR: cfgDir() }, cwd: d, makeContext: failing(new JiraError('not_found', 'Jira answered 404 on GET /rest/api/3/issue/NOPE-1', { status: 404 })) });
  assert.equal(code, 2, o.out.join('\n'));
  assert.match(o.out.join('\n'), /NOPE-1/);
  assert.match(o.out.join('\n'), /not found|no such issue|404/);
});

test('jiraErrors: not_found and bad_request are data errors, auth, forbidden and network stay environment', () => {
  const exit = (code: string): number => { try { jiraErrors(new JiraError(code as never, 'x')); } catch (e) { return (e as { exitCode: number }).exitCode; } return -1; };
  assert.equal(exit('not_found'), 2); assert.equal(exit('bad_request'), 2);
  for (const c of ['auth', 'forbidden', 'network', 'no_credentials', 'not_trusted', 'quota']) assert.equal(exit(c), 3, c);
});
