// Usage tally: which plangraph command forms and skills Claude really used, counted from Claude Code session transcripts (JSONL).
// Only tool_use inputs of Bash and Skill are looked at and only counts are printed: no prompt text, no file contents, no command arguments.
//   node scripts/usage-tally.ts [--dir DIR] [--since YYYY-MM-DD]      (default dir: ~/.claude/projects, searched recursively)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registry, resolveCommand } from '../src/registry.ts';

export interface Tally { commands: Map<string, number>; skills: Map<string, number>; used: Set<string> }
const SKILLS = fs.readdirSync(path.join(import.meta.dirname, '..', 'skills'));
const bump = (m: Map<string, number>, k: string): void => { m.set(k, (m.get(k) ?? 0) + 1); };

/** The plangraph command forms in one shell command line: the registry key, plus the first flag (`status --blockers`) or, for `flow`, its subcommand word. Arguments are dropped. Pure. */
export function commandForms(line: string): { form: string; key: string }[] {
  const out: { form: string; key: string }[] = [];
  for (const m of line.matchAll(/(?:^|[\s;&|(])(?:node\s+\S*\/)?plangraph\s+([^;&|)\n]*)/g)) {
    const argv = (m[1] ?? '').trim().split(/\s+/).filter(Boolean);
    const r = resolveCommand(registry, argv);
    if (!r) continue;
    const flag = r.rest.find((t) => /^--?[a-z][a-z-]*/.test(t))?.replace(/=.*/, '');
    const sub = r.name === 'flow' && /^[a-z][a-z-]*$/.test(r.rest[0] ?? '') ? r.rest[0] : undefined;
    out.push({ form: [r.name, sub, flag].filter(Boolean).join(' '), key: r.name });
  }
  return out;
}

/** Add the counts of one transcript (its JSONL text) to a tally. A tool_use seen twice (same id) counts once; lines before `since` (ms) are skipped. */
export function tallyText(text: string, t: Tally, seen: Set<string> = new Set(), since = 0): void {
  for (const line of text.split('\n')) {
    if (!line.includes('tool_use')) continue;
    let j: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type !== 'assistant' || !Array.isArray(j.message?.content)) continue;
    if (since && j.timestamp && Date.parse(j.timestamp) < since) continue;
    for (const c of j.message.content as { type?: string; id?: string; name?: string; input?: { skill?: unknown; command?: unknown } }[]) {
      if (c?.type !== 'tool_use') continue;
      if (c.id) { if (seen.has(c.id)) continue; seen.add(c.id); }
      if (c.name === 'Skill' && typeof c.input?.skill === 'string') {
        const m = /^plangraph:([a-z]+)$/.exec(c.input.skill), s = m ? (m[1] as string) : c.input.skill;
        if (m || SKILLS.includes(s)) bump(t.skills, s);
      } else if (c.name === 'Bash' && typeof c.input?.command === 'string') {
        for (const f of commandForms(c.input.command)) { bump(t.commands, f.form); t.used.add(f.key); }
      }
    }
  }
}

const jsonl = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) out.push(p); } };
  if (fs.existsSync(dir)) walk(dir);
  return out;
};

/** The report: a table sorted by count, then the registered commands and skills never used. Pure. */
export function render(t: Tally, files: number): string {
  const rows = [...[...t.commands].map(([k, n]) => ['command', k, n] as const), ...[...t.skills].map(([k, n]) => ['skill', k, n] as const)].sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]));
  const lines = [`transcripts read: ${files}`, '', 'count  kind     form', ...rows.map(([kind, k, n]) => `${String(n).padStart(5)}  ${kind.padEnd(7)}  ${k}`)];
  if (!rows.length) lines.push('    (none)');
  const never = (names: string[], used: (n: string) => boolean): string => names.filter((n) => !used(n)).sort().join(', ') || '(none)';
  lines.push('', `commands never used: ${never([...registry.keys()], (n) => t.used.has(n))}`, `skills never used: ${never(SKILLS, (n) => t.skills.has(n))}`);
  return `${lines.join('\n')}\n`;
}

function main(): number {
  const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const dir = arg('dir') ?? path.join(os.homedir(), '.claude/projects'), sinceArg = arg('since');
  if (sinceArg !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(sinceArg)) { process.stderr.write('--since needs YYYY-MM-DD\n'); return 2; }
  const since = sinceArg ? Date.parse(`${sinceArg}T00:00:00Z`) : 0;
  const t: Tally = { commands: new Map(), skills: new Map(), used: new Set() }, seen = new Set<string>();
  const files = jsonl(dir).filter((f) => !since || fs.statSync(f).mtimeMs >= since);
  for (const f of files) { try { tallyText(fs.readFileSync(f, 'utf8'), t, seen, since); } catch { /* unreadable file: skipped */ } }
  process.stdout.write(render(t, files.length));
  return 0;
}
if (import.meta.main) process.exitCode = main();
