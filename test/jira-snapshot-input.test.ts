// --jira FILE input: a file that is not a Jira snapshot is a data error (exit 2) that says what was passed and what to pass instead.
// It was an internal error (exit 5, "unsupported snapshot schema") because loadJiraSnap let the library's JiraError escape.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadJiraSnap } from '../src/commands/shared.ts';
import { PlangraphError } from '../src/errors.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-jirasnap-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const write = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const isData = (re: RegExp, hint: RegExp) => (e: unknown) =>
  e instanceof PlangraphError && e.code === 'DATA' && e.exitCode === 2 && re.test(e.message) && hint.test(e.hint ?? '');

// the fetch cache (.plangraph/cache/jira.jsonl): one observation per line, no schema line
const OBSERVATION = JSON.stringify({ sys: 'jira:eco', xid: 'PRJ-1', type: 'ticket', fields: { assignee: 'A B', status: 'To Do', summary: 's', updated: '2026-11-22' }, links: [], fp: 'x', seen: '2026-12-02' });

test('the fetch cache passed as --jira is a data error that names the right file to pass', async () => {
  const f = write('cache.jsonl', OBSERVATION + '\n' + OBSERVATION + '\n');
  await assert.rejects(loadJiraSnap(f), isData(/cache\.jsonl is not a Jira snapshot.*fetch cache/s, /record fingerprints --from-cache/));
});

test('a snapshot with another schema number is a data error', async () => {
  const f = write('v9.jsonl', '{"schema":9,"meta":{}}\n');
  await assert.rejects(loadJiraSnap(f), isData(/v9\.jsonl is not a Jira snapshot/, /ingest jira pull/));
});

test('an empty file is a data error', async () => {
  const f = write('empty.jsonl', '');
  await assert.rejects(loadJiraSnap(f), isData(/empty\.jsonl is not a Jira snapshot/, /ingest jira pull/));
});

test('a real snapshot still loads', async () => {
  const f = write('ok.jsonl', '{"schema":1,"meta":{"a":1}}\n');
  assert.deepEqual(await loadJiraSnap(f), {});
});
