// lib/fetch/origin.ts: the github repository a checkout's origin names, used only to print the exact connect line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { githubRepoOfUrl, originRepo } from '../lib/fetch/origin.ts';

test('githubRepoOfUrl reads https, ssh and scp forms and refuses everything else', () => {
  for (const u of ['https://github.com/o/r.git', 'https://github.com/o/r', 'https://tok@github.com/o/r.git', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r.git', 'https://github.com/o/r/'])
    assert.equal(githubRepoOfUrl(u), 'o/r', u);
  for (const u of ['', 'https://gitlab.com/o/r.git', 'https://github.com/o', 'https://github.com/o/r/x', 'https://github.com/../r', 'git@github.com:o/r x'])
    assert.equal(githubRepoOfUrl(u), null, u);
});

test('originRepo reads origin of a checkout, and gives null with no remote or no repository', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-')));
  try {
    assert.equal(originRepo(d), null);
    const g = (...a: string[]) => assert.equal(spawnSync('git', a, { cwd: d, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).status, 0);
    g('init', '-q'); assert.equal(originRepo(d), null);
    g('remote', 'add', 'origin', 'https://github.com/Acme/web.git'); assert.equal(originRepo(d), 'Acme/web');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
