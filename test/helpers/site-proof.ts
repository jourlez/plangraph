// A trust proof for tests (lib/fetch/trust.ts proveTrusted): the only way to get one is to trust the target, so this trusts it in a
// temporary config directory (never the real ~/.config/plangraph) and returns the proof.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proveTrusted, trust } from '../../lib/fetch/trust.ts';
import type { SiteProof } from '../../lib/fetch/trust.ts';

const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** The proof that `target` is trusted (in a temporary trust file made for this call). */
export function proofFor(target: string): SiteProof {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-proof-')));
  made.push(dir);
  const env = { PLANGRAPH_CONFIG_DIR: dir };
  trust(target, env);
  const p = proveTrusted(target, env);
  if (p === null) throw new Error(`proofFor: ${target} was not trusted`);
  return p;
}
