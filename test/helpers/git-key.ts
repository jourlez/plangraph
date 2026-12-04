import fs from 'node:fs';
import path from 'node:path';
// A fixed pseudonym key for tests that compute git author refs (`emailRef(email, KEY)`) without touching any config directory.
export const KEY = Buffer.alloc(32, 7);
export const OTHER_KEY = Buffer.alloc(32, 9);
/** A harness that runs the CLI with CLAUDE_PLUGIN_DATA=<dir> seeds the pseudonym key there, so the author refs of two runs agree (a real install makes a random key once). */
export function seedKey(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const f = path.join(dataDir, 'pseudonym.key');
  if (!fs.existsSync(f)) fs.writeFileSync(f, `${KEY.toString('hex')}\n`, { mode: 0o600 });
}
