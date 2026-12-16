// The config root of the trust list (lib/fetch/trust.ts) in the cases the other trust tests leave: no account home, the operating system's own home,
// the XDG and HOME fallbacks, a trust file refused for a moved directory, and the shapes of the ado, azure and entra targets. Temporary folders only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountHome, canonicalTarget, configRoot, setAccountHome, trust, trustLine, trustProblems, userConfigDir } from '../lib/fetch/trust.ts';

const made: string[] = [];
after(() => { setAccountHome(null); for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-more-'))); made.push(d); return d; };
const G = 'AAAAAAAA-0000-4000-8000-00000000000A';

test('the account home is the operating system one until a test replaces it; null puts the real one back', () => {
  setAccountHome(() => '/fixed/home');
  assert.equal(accountHome({}), '/fixed/home');
  setAccountHome(null);
  assert.equal(accountHome({ HOME: '/not/used' }), os.userInfo().homedir || null);
});

test('inside Claude Code without an account home nothing is read or written, and trust() says why', () => {
  const dir = tmp(), env = { CLAUDECODE: '1', HOME: dir, PLANGRAPH_CONFIG_DIR: path.join(dir, 'cfg') };
  for (const none of [null, 'relative/home']) {
    setAccountHome(() => none);
    const r = configRoot(env);
    assert.match(r.problem ?? '', /home directory of your account cannot be determined/, String(none));
    assert.throws(() => trust('github:o/r', env), /trust: refused: .*cannot be determined/);
    assert.ok(trustProblems(env).some((p) => /cannot be determined.*trusted-sites\.json ignored/.test(p)));
  }
  setAccountHome(null);
  assert.equal(fs.existsSync(path.join(dir, 'cfg')), false, 'nothing was created');
});

test('inside Claude Code only the fixed directory of the account home counts; the same real path is accepted', () => {
  const home = tmp(), other = tmp();
  setAccountHome(() => home);
  const fixed = path.join(home, '.config', 'plangraph');
  assert.equal(configRoot({ CLAUDECODE: '1', HOME: home }).problem, null);
  assert.equal(configRoot({ CLAUDECODE: '1', PLANGRAPH_CONFIG_DIR: fixed }).problem, null);
  assert.match(configRoot({ CLAUDE_CODE_ENTRYPOINT: 'cli', PLANGRAPH_CONFIG_DIR: path.join(other, 'x') }).problem ?? '', /only in .*plangraph; the environment .* names .*not read or written/);
  assert.equal(configRoot({ PLANGRAPH_CONFIG_DIR: path.join(other, 'x') }).problem, null, 'outside Claude Code the environment decides');
  setAccountHome(null);
});

test('the user config directory: PLANGRAPH_CONFIG_DIR, else XDG_CONFIG_HOME/plangraph, else HOME/.config/plangraph, else the operating system home', () => {
  const d = tmp();
  assert.equal(userConfigDir({ PLANGRAPH_CONFIG_DIR: d }), d);
  assert.equal(userConfigDir({ XDG_CONFIG_HOME: d }), path.join(d, 'plangraph'));
  assert.equal(userConfigDir({ HOME: d }), path.join(d, '.config', 'plangraph'));
  assert.equal(userConfigDir({}), path.join(os.homedir(), '.config', 'plangraph'));
});

test('ado, azure and entra targets: organization names keep their case, GUIDs are stored lower case, anything else is not a target', () => {
  assert.equal(canonicalTarget('ado:Example-Org'), 'ado:Example-Org');
  assert.equal(canonicalTarget(`azure:${G}`), `azure:${G.toLowerCase()}`);
  assert.equal(canonicalTarget(`entra:${G}`), `entra:${G.toLowerCase()}`);
  for (const bad of ['ado:', 'ado:has space', 'ado:a/b', `ado:${'a'.repeat(51)}`, 'azure:not-a-guid', `azure:${G}x`, 'entra:contoso.onmicrosoft.com', 'github:no-slash', 'github:a/b/c', 'ado:..', 'ado:x://y', ' ado:x', 'nocolon', ':x', 5 as never]) assert.equal(canonicalTarget(bad), null, String(bad));
  assert.equal(trustLine('ado:Example-Org'), 'plangraph setup trust ado:Example-Org');
});
