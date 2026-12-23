// The real Windows lookup against a real `cmdkey` entry, the way a person saves a token (Credential Manager). Windows only: the script is PowerShell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getCredentials } from '../lib/jira/credentials.ts';

const SERVICE = `plangraph-jira-test-${process.pid}`, EMAIL = 'ci@example.invalid', TOKEN = 'FAKE-windows-vault-token-0123456789';

test('a token saved with cmdkey is read, and a missing entry is no credential', { skip: process.platform !== 'win32' }, async () => {
  const ask = () => getCredentials({ env: { ...process.env, JIRA_EMAIL: '', JIRA_API_TOKEN: '', JIRA_OP_REF: '' }, platform: 'win32', names: { service: SERVICE } });
  await assert.rejects(ask, /no Jira credentials/);
  execFileSync('cmdkey', [`/generic:${SERVICE}`, `/user:${EMAIL}`, `/pass:${TOKEN}`], { stdio: 'ignore' });
  try {
    const c = await ask();
    assert.deepEqual([c.source, c.email, c.token], ['keychain', EMAIL, TOKEN]);
  } finally { execFileSync('cmdkey', [`/delete:${SERVICE}`], { stdio: 'ignore' }); }
});
