// Runs the real Claude Code plugin validator on this repo when its binary is present. Fails on any ERROR and on any warning
// that is not in the documented list below. Skips cleanly when the binary is absent (CI without Claude Code, other machines).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sealedTmp } from './helpers/sealed-tmp.ts';

const root = path.resolve(import.meta.dirname, '..');
// Warnings we accept, each with the reason. Anything else fails this test. `line` matches one whole warning line of the
// "⚠ Found N warning" block (the text after "❯ "), anchored at both ends; `id` matches a "(CODE)" tag if the validator gives one.
const ALLOWED_WARNINGS: Array<{ id?: string; line: RegExp; why: string }> = [
  {
    // printed by Claude Code 2.1.336 (not by 2.1.334). It is about publishing to the claude.ai plugin catalog, which plangraph does not
    // target; the warning itself says Claude Code loads the plugin. bin/ is how `plangraph` and `plangraph-solve-run` get on the Bash PATH
    // that every skill calls, so moving the files out would break the Claude Code install that README and docs/GETTING-STARTED.md describe.
    line: /^bin: claude\.ai refuses a plugin with files in its bin\/ folder, though Claude Code loads it\. To publish there, move the files to another folder and run them by path\.$/,
    why: 'claude.ai catalog only; Claude Code loads bin/ and plangraph needs it for its PATH commands',
  },
];

// the "❯ ..." lines right under each "⚠ Found N warning(s):" header, up to the next section
function warningLines(out: string): string[] {
  const lines = out.split('\n'), found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^⚠ Found \d+ (?:plugin directory )?warnings?:?$/.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const s = lines[j].trim();
      if (s === '') continue;
      if (!s.startsWith('❯ ')) break;
      found.push(s.slice(2));
    }
  }
  return found;
}

function findBinary(): string | null {
  const env = process.env.PLANGRAPH_CLAUDE_BIN;
  if (env) return fs.existsSync(env) ? env : null;
  const ext = path.join(os.homedir(), '.vscode', 'extensions');
  let dirs: string[] = [];
  try { dirs = fs.readdirSync(ext).filter((d) => /^anthropic\.claude-code-[\d.]+-/.test(d)); } catch { return null; }
  dirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const d of dirs.reverse()) { const c = path.join(ext, d, 'resources', 'native-binary', 'claude'); if (fs.existsSync(c)) return c; }
  return null;
}

const bin = findBinary();
test('claude plugin validate reports no error and only documented warnings', { skip: bin ? false : 'no Claude Code binary (set PLANGRAPH_CLAUDE_BIN to enable)' }, () => {
  // the binary's temp dir (TMPDIR) is inside our own temp dir, so whatever it leaves there (mode-000 dirs included) is removed with it
  const t = sealedTmp('plangraph-validate-'), home = path.join(t.dir, 'home');
  fs.mkdirSync(home);
  try {
    const r = spawnSync(bin as string, ['plugin', 'validate', root], { encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: t.tmpdir, CLAUDE_CODE_TMPDIR: t.tmpdir }, timeout: 60000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    assert.equal(r.status, 0, `validator exited ${r.status}:\n${out}`);
    assert.ok(/Validation passed/.test(out), out);
    assert.ok(!/✘|\bERROR\b|Validation failed/.test(out), `validator reported an error:\n${out}`);
    // marketplace/manifest warnings are never allowed; directory-check warnings only from the list
    assert.ok(!/No marketplace description|Hosts not declared/.test(out), `manifest warning came back:\n${out}`);
    const warned = [...out.matchAll(/\(([A-Z][A-Z0-9_]+)\)/g)].map((m) => m[1]);
    for (const id of warned) assert.ok(ALLOWED_WARNINGS.some((a) => a.id === id), `undocumented validator warning ${id}:\n${out}`);
    const header = /Found (\d+) (?:plugin directory )?warning/g; let total = 0, m: RegExpExecArray | null;
    while ((m = header.exec(out))) total += Number(m[1]);
    const lines = warningLines(out);
    assert.equal(lines.length, total, `the validator announced ${total} warnings but listed ${lines.length}:\n${out}`);
    for (const l of lines) assert.ok(ALLOWED_WARNINGS.some((a) => a.line.test(l)), `undocumented validator warning "${l}":\n${out}`);
    assert.ok(total <= ALLOWED_WARNINGS.length, `${total} warnings but only ${ALLOWED_WARNINGS.length} are documented:\n${out}`);
  } finally { t.remove(); }
  assert.equal(fs.existsSync(t.dir), false, 'nothing left behind');
});

test('the declared network hosts match what lib/jira/host.ts can reach', () => {
  const man = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/plugin.json'), 'utf8'));
  // jira: lib/jira/host.ts. solver first run: pypi.org (index) and files.pythonhosted.org (files) for uv and the pip fallback (bin/plangraph-solve.lock,
  // solver/solver-requirements.txt); github.com and release-assets.githubusercontent.com only when uv must download a Python (python-build-standalone,
  // docs/SOLVER.md "What the first run downloads").
  const hosts = ['api.atlassian.com', '*.atlassian.net', 'pypi.org', 'files.pythonhosted.org', 'github.com', 'release-assets.githubusercontent.com'];
  // the read-only readers of lib/fetch/az.ts: Azure DevOps, Azure Resource Manager and Microsoft Graph (docs/AZURE.md)
  const azure = ['dev.azure.com', 'management.azure.com', 'graph.microsoft.com'];
  assert.deepEqual(man.network?.hosts, [...hosts, ...azure]);
  const solver = fs.readFileSync(path.join(root, 'docs/SOLVER.md'), 'utf8');
  for (const h of hosts.slice(2)) assert.ok(solver.includes(h), `docs/SOLVER.md does not explain ${h}`);
  assert.ok(fs.readFileSync(path.join(root, 'bin/plangraph-solve.lock'), 'utf8').includes('registry = "https://pypi.org/simple"'), 'the lock no longer points at pypi.org: update network.hosts');
  assert.ok(!/--index-url|--extra-index-url|-i https?:/.test(fs.readFileSync(path.join(root, 'bin/plangraph-solve-run'), 'utf8')), 'the launcher names another package index: update network.hosts');
  const jira = fs.readFileSync(path.join(root, 'lib/jira/host.ts'), 'utf8');
  assert.ok(jira.includes("host === 'api.atlassian.com'") && /atlassian\\\.net\$\//.test(jira), 'lib/jira/host.ts host rules changed: update network.hosts');
  const mk = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.ok(typeof mk.description === 'string' && mk.description.length > 20, 'marketplace needs a description');
});

test('the hash-pinned requirements file lives outside bin/ and is the one the launcher reads', () => {
  assert.ok(fs.existsSync(path.join(root, 'solver/solver-requirements.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'bin/solver-requirements.txt')));
  assert.ok(fs.readFileSync(path.join(root, 'bin/plangraph-solve-run'), 'utf8').includes('../solver/solver-requirements.txt'));
});
