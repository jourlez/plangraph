// Routing probe (the release gate of the 2.0 surface): plain sentences go through the real `claude` binary and we record which plangraph skill
// and which plangraph command Claude picks first. A case passes when the skill is one of the expected ones, or no skill fires and the first
// command is an expected one; a negative case passes when no plangraph skill or command is used. Spends a few cents per run (haiku).
//   node scripts/routing-probe.ts --design new --plugin DIR [--model haiku] [--jobs 3] [--out FILE]
//   node scripts/routing-probe.ts --design old [--model haiku]     (the installed plugin: the baseline measured on the previous release)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export interface Expect { skill?: string[]; cmd?: string[]; none?: boolean }
export interface Result { skill: string | null; cmd: string | null }

/** First plangraph Skill and first plangraph command of a `claude -p --output-format stream-json` transcript. Pure. */
export function parseStream(text: string): Result {
  let skill: string | null = null, cmd: string | null = null;
  for (const line of text.split('\n')) {
    let j: { type?: string; message?: { content?: { type?: string; name?: string; input?: { skill?: string; command?: string } }[] } };
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type !== 'assistant') continue;
    for (const c of j.message?.content ?? []) {
      if (c.type !== 'tool_use') continue;
      if (c.name === 'Skill' && skill === null && typeof c.input?.skill === 'string' && !/^(?!plangraph:)[^:]+:/.test(c.input.skill)) skill = c.input.skill.replace(/^plangraph:/, ''); // another plugin's skill is not a plangraph route
      if (c.name === 'Bash' && cmd === null && typeof c.input?.command === 'string') {
        const m = /(?:^|[\s;&|(])(?:node\s+\S*\/)?plangraph\s+([a-z][a-z-]*)/.exec(c.input.command);
        if (m) cmd = m[1] as string;
      }
    }
  }
  return { skill, cmd };
}
/** Does a result meet an expectation? Pure. */
export function grade(expect: Expect, r: Result): boolean {
  if (expect.none) return r.skill === null && r.cmd === null;
  if (r.skill !== null) return (expect.skill ?? []).includes(r.skill);
  return r.cmd !== null && (expect.cmd ?? []).includes(r.cmd);
}

function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

async function main(): Promise<number> {
  const design = arg('design') === 'old' ? 'old' : 'new', plugin = arg('plugin'), model = arg('model', 'haiku') as string, jobs = Number(arg('jobs', '3')), outFile = arg('out');
  if (design === 'new' && !plugin) { process.stderr.write('--plugin DIR is required for --design new\n'); return 2; }
  const root = path.resolve(import.meta.dirname, '..');
  const fx = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/routing-probe.json'), 'utf8')) as { workspace: { plan: string }; cases: { id: string; say: string; new: Expect; old?: Expect }[] };
  const bin = fs.readdirSync(path.join(os.homedir(), '.vscode/extensions')).filter((d) => d.startsWith('anthropic.claude-code-')).sort().map((d) => path.join(os.homedir(), '.vscode/extensions', d, 'resources/native-binary/claude')).filter((p) => fs.existsSync(p)).at(-1);
  if (!bin) { process.stderr.write('no claude binary found\n'); return 3; }
  // the workspace: a git repo with one superpowers plan, taken in with the CLI of the design under test (the old CLI for the baseline)
  const cli = design === 'new' ? path.join(root, 'bin/plangraph') : arg('old-cli', '') as string;
  const make = (): string => {
    const w = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-probe-'));
    const sh = (c: string, a: string[]) => spawnSync(c, a, { cwd: w, encoding: 'utf8' });
    sh('git', ['init', '-q']); fs.mkdirSync(path.join(w, 'docs/superpowers/plans'), { recursive: true });
    fs.writeFileSync(path.join(w, 'docs/superpowers/plans/checkout.md'), fx.workspace.plan);
    fs.writeFileSync(path.join(w, 'backlog.json'), '{"issues":[]}\n');
    sh('git', ['add', '.']); sh('git', ['-c', 'user.name=probe', '-c', 'user.email=probe@example.test', 'commit', '-qm', 'plan']);
    if (cli) {
      const run = (a: string[]) => sh('node', [cli, ...a]);
      if (design === 'new') { run(['setup', 'init']); run(['ingest', 'plan', 'docs/superpowers/plans/checkout.md']); run(['maintain', 'build']); } else { run(['init']); run(['sp-ingest', 'docs/superpowers/plans/checkout.md']); run(['build']); }
    }
    return w;
  };
  const claudeArgs = ['-p', '--model', model, '--output-format', 'stream-json', '--verbose', '--max-turns', '6', '--allowedTools', 'Skill', 'Bash(plangraph:*)', 'Read', 'Glob', 'Grep'];
  if (design === 'new') claudeArgs.push('--plugin-dir', plugin as string, '--settings', JSON.stringify({ enabledPlugins: { 'plangraph@plangraph-marketplace': false } }));
  const node26 = fs.readdirSync(path.join(os.homedir(), '.nvm/versions/node')).filter((d) => d.startsWith('v26')).sort().at(-1);
  const env = { ...process.env, PATH: `${node26 ? path.join(os.homedir(), '.nvm/versions/node', node26, 'bin') + path.delimiter : ''}${process.env.PATH}` };
  const runCase = (c: { id: string; say: string }): Promise<{ id: string; r: Result }> => new Promise((resolve) => {
    const w = make(), p = spawn(bin, claudeArgs, { cwd: w, env }); let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', () => {});
    p.stdin.end(c.say);
    const t = setTimeout(() => p.kill('SIGKILL'), 240000);
    p.on('close', () => { clearTimeout(t); fs.rmSync(w, { recursive: true, force: true }); resolve({ id: c.id, r: parseStream(out) }); });
  });
  const results: { id: string; say: string; expect: Expect; r: Result; ok: boolean }[] = [];
  const queue = [...fx.cases];
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      const expect = c[design];
      if (!expect) continue; // a case written for the new design only is skipped by --design old
      const { r } = await runCase(c);
      results.push({ id: c.id, say: c.say, expect, r, ok: grade(expect, r) });
    }
  }));
  results.sort((a, b) => fx.cases.findIndex((c) => c.id === a.id) - fx.cases.findIndex((c) => c.id === b.id));
  for (const x of results) process.stdout.write(`${x.ok ? 'PASS' : 'FAIL'} ${x.id.padEnd(15)} skill=${String(x.r.skill).padEnd(12)} cmd=${String(x.r.cmd).padEnd(10)} expected ${JSON.stringify(x.expect)}\n`);
  const pass = results.filter((x) => x.ok).length;
  process.stdout.write(`design=${design} model=${model} passed ${pass}/${results.length}\n`);
  if (outFile) fs.writeFileSync(outFile, `${JSON.stringify({ design, model, pass, total: results.length, results }, null, 2)}\n`);
  return 0;
}
if (import.meta.main) process.exitCode = await main();
