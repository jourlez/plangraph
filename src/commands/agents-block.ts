// The steer block of `plangraph setup init --agents [FILE]`: the lines of lib/steer.ts agentsSnippet() between two marker lines, written into
// AGENTS.md (or FILE, a path inside the repository). It decides everything before anything is written: planAgentsBlock reads the file and returns
// the whole new text, or throws; init writes it after its own steps. Only the marked block is ever replaced; every other byte of the file stays.
import path from 'node:path';
import fs from 'node:fs';
import { readCapped } from '../../lib/jsonl.ts';
import { precheckTargets } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { AGENTS_START, AGENTS_END, agentsSnippet } from '../../lib/steer.ts';
import { usage } from './shared.ts';

const DEFAULT_AGENTS_FILE = 'AGENTS.md';
export interface AgentsPlan { file: string; label: string; action: 'created' | 'appended' | 'updated' | 'unchanged'; text: string }
const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** The new text of the instructions file. A symlink, a directory or a path outside `root` is REFUSED (exit 4); markers that do not pair up are a usage error (exit 2). */
export function planAgentsBlock(root: string, name: string | undefined): AgentsPlan {
  const file = path.resolve(root, name ?? DEFAULT_AGENTS_FILE), label = oneLine(path.relative(root, file).split(path.sep).join('/'), 120);
  precheckTargets({ root }, [file]);
  if (!fs.existsSync(file)) return { file, label, action: 'created', text: `${[AGENTS_START, ...agentsSnippet(), AGENTS_END].join('\n')}\n` };
  let old: string;
  try { old = readCapped(file, 1024 * 1024); } catch { throw usage(`${label} is not a readable text file of at most 1 MiB; nothing was written`); }
  const eol = old.includes('\r\n') ? '\r\n' : '\n', block = [AGENTS_START, ...agentsSnippet(), AGENTS_END].join(eol);
  const starts = count(old, AGENTS_START), ends = count(old, AGENTS_END), a = old.indexOf(AGENTS_START), b = old.indexOf(AGENTS_END);
  if (starts === 0 && ends === 0) return { file, label, action: 'appended', text: old === '' ? `${block}${eol}` : `${old}${old.endsWith(eol) ? '' : eol}${eol}${block}${eol}` };
  if (starts !== 1 || ends !== 1 || b < a) throw usage(`${label} has a plangraph marker without its pair, or more than one block; fix the file by hand. Nothing was written`);
  const text = `${old.slice(0, a)}${block}${old.slice(b + AGENTS_END.length)}`;
  return { file, label, action: text === old ? 'unchanged' : 'updated', text };
}

/** Does the repository's default AGENTS.md already hold the plangraph block? Read only, capped; any problem reads as no. */
export function hasAgentsBlock(root: string): boolean {
  try { return readCapped(path.join(root, DEFAULT_AGENTS_FILE), 1024 * 1024).includes(AGENTS_START); } catch { return false; }
}
