// TEMPORARY (Windows debugging): prints what the consent hook sees for a Write into the trust directory. Removed once the output is read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consentHook } from '../src/commands/consent.ts';
import { touchesProtectedFile } from '../lib/consent/classify.ts';

const say = (k: string, v: unknown) => console.log(`WDBG ${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'))), env = { HOME: home, PLANGRAPH_CONFIG_DIR: path.join(home, 'cfg') };
const target = path.join(home, '.config/plangraph/trust/x.json');
say('target', target);
for (const cwd of ['/work/r', path.resolve('/work/r'), home]) {
  say(`touches cwd=${cwd}`, touchesProtectedFile('Write', { file_path: target }, { env, cwd }));
  for (const mode of ['acceptEdits', undefined]) {
    const stdin = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: target, content: '{}' }, cwd, ...(mode ? { permission_mode: mode } : {}) });
    say(`hook cwd=${cwd} mode=${mode}`, consentHook(stdin, env).slice(0, 200));
  }
}
