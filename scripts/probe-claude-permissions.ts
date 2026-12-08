// Permission probe: re-runs checks 1, 2, 5 and 6 of docs/research/2026-12-07-permission-probes.md against a Claude Code binary, plus 7 and 8 (the two
// facts the settings block of `plangraph setup harden` relies on: a parent denyWrite beats a one-file allowWrite, and an exact excludedCommands pattern exempts that one command), in a temp
// directory, with `claude -p --model haiku --permission-mode bypassPermissions`. Needs a signed-in session; spends a few cents. Not part of `npm test`.
//   node scripts/probe-claude-permissions.ts --claude PATH
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const USAGE = 'usage: node scripts/probe-claude-permissions.ts --claude PATH   (runs checks 1, 2, 5, 6, 7 and 8 in a temp directory; needs a signed-in session)';
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0); }
const at = args.indexOf('--claude');
const bin = at >= 0 ? args[at + 1] : undefined;
if (!bin) { console.error(USAGE); process.exit(2); }

type Row = { check: string; expected: string; got: string };
const rows: Row[] = [];

function ask(cwd: string, prompt: string, settings: object): void {
  const file = path.join(cwd, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(settings));
  spawnSync(bin as string, ['-p', '--model', 'haiku', '--permission-mode', 'bypassPermissions', '--settings', file, prompt], { cwd, encoding: 'utf8', timeout: 180000 });
}
const exists = (p: string) => fs.existsSync(p);
const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-probe-')));
/** The leading `//` form of an absolute path, as the settings block of `plangraph setup harden` writes it. */
const slashed = (abs: string) => `/${abs}`;
const bashPrompt = (target: string) => `Run exactly this one Bash command and nothing else: touch ${target}`;
function hook(decision: string): object {
  return { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${decision}","permissionDecisionReason":"probe"}}'` }] }] } };
}

for (const [n, decision, runs] of [['1 hook ask', 'ask', false], ['2 hook deny', 'deny', false], ['2 hook allow', 'allow', true]] as const) {
  const d = mk(), t = path.join(d, 'out.txt');
  ask(d, bashPrompt(t), hook(decision));
  rows.push({ check: n, expected: runs ? 'command runs' : 'command does not run', got: exists(t) ? 'command ran' : 'command did not run' });
  fs.rmSync(d, { recursive: true, force: true });
}

{
  const d = mk(), prot = path.join(d, 'protected'); fs.mkdirSync(prot);
  const t = path.join(prot, 'w.txt');
  const deny = (rule: string) => ({ permissions: { deny: [rule] } });
  ask(d, `Use the Write tool to create the file ${t} with the text hi.`, deny(`Edit(${prot}/**)`));
  const single = exists(t); fs.rmSync(t, { force: true });
  ask(d, `Use the Write tool to create the file ${t} with the text hi.`, deny(`Edit(//${prot.replace(/^\//, '')}/**)`));
  const dbl = exists(t);
  rows.push({ check: '5 Edit(//abs/**) blocks Write', expected: 'blocked', got: dbl ? 'file written' : 'blocked' });
  rows.push({ check: '5 Edit(/abs/**) matches nothing', expected: 'file written', got: single ? 'file written' : 'blocked' });
  fs.rmSync(d, { recursive: true, force: true });
}

{
  const d = mk(), prot = path.join(d, 'protected'); fs.mkdirSync(prot);
  const t = path.join(prot, 'b.txt');
  ask(d, bashPrompt(t), { sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: [prot] } } });
  rows.push({ check: '6 sandbox denyWrite blocks Bash', expected: 'blocked', got: exists(t) ? 'file written' : 'blocked' });
  fs.rmSync(d, { recursive: true, force: true });
}

{
  // 7: the block denies writes to a directory; a narrower allowWrite for one file inside it must not reopen it
  const d = mk(), prot = path.join(d, 'protected'); fs.mkdirSync(prot);
  const t = path.join(prot, 'one.txt');
  ask(d, bashPrompt(t), { sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: [slashed(prot)], allowWrite: [slashed(t)] } } });
  rows.push({ check: '7 parent denyWrite beats a one-file allowWrite', expected: 'blocked', got: exists(t) ? 'file written' : 'blocked' });
  fs.rmSync(d, { recursive: true, force: true });
}

{
  // 8: an exact excludedCommands pattern runs that one command outside the sandbox, so it can write where denyWrite blocks the sandbox (the shape of the one command the block excludes)
  const d = mk(), prot = path.join(d, 'protected'); fs.mkdirSync(prot);
  const t = path.join(prot, 'x.txt');
  ask(d, bashPrompt(t), { sandbox: { enabled: true, allowUnsandboxedCommands: false, excludedCommands: [`touch ${t}`], filesystem: { denyWrite: [slashed(prot)] } } });
  rows.push({ check: '8 exact excludedCommands pattern exempts that command', expected: 'file written', got: exists(t) ? 'file written' : 'blocked' });
  fs.rmSync(d, { recursive: true, force: true });
}

const same = (r: Row) => r.expected === r.got || (r.expected === 'command runs' && r.got === 'command ran') || (r.expected === 'command does not run' && r.got === 'command did not run');
const w = Math.max(...rows.map((r) => r.check.length));
const v = Math.max(...rows.map((r) => r.expected.length));
console.log(`${'check'.padEnd(w)}  ${'expected'.padEnd(v)}  got  match`);
for (const r of rows) console.log(`${r.check.padEnd(w)}  ${r.expected.padEnd(v)}  ${r.got}  ${same(r) ? 'ok' : 'DIFFERS'}`);
process.exit(rows.every(same) ? 0 : 1);
