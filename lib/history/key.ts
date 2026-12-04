// lib/history/key.ts: the secret key behind git author refs (`git:<HMAC-SHA256(key, email)>`). ENISA, Pseudonymisation techniques and best practices
// (Nov 2019), 7.2: a plain hash of an email address is "a weak technique for pseudonymisation", a dictionary attack is trivial; 7.3: a keyed hash
// (MAC) protects "as long as the secret key is securely stored". So the key lives in the user config directory (mode 0600), never in the repository
// whose cache it protects: a copied or leaked cache carries no way to test a guessed email. A key that cannot be read or created (no usable config
// directory, a malformed file, a symbolic link) is replaced by a key for this one run and the reason is returned; the bad file is never overwritten.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configRoot, secretsDir } from '../fetch/trust.ts';

const KEY_FILE = 'pseudonym.key';
const HEX = /^[0-9a-f]{64}$/;
type Env = Readonly<Record<string, string | undefined>>;

/** A non-secret label of a key (one-way, domain separated): lets a cache say which key made its refs without holding the key. */
export const keyId = (key: Buffer | string): string => crypto.createHash('sha256').update('plangraph-pseudonym-kid\0').update(key).digest('hex').slice(0, 16);

export function pseudonymKey(env: Env = process.env): { key: Buffer; note: string | null } {
  const oneRun = (why: string): { key: Buffer; note: string } => ({ key: crypto.randomBytes(32), note: `${why}: git author refs use a key made for this run only, so they are not stable and confirmed people are not matched next time` });
  const root = configRoot(env);
  if (root.problem !== null) return oneRun(`no usable plangraph config directory (${root.problem.slice(0, 160)})`);
  const dir = secretsDir(env), file = path.join(dir, KEY_FILE);
  const read = (): { key: Buffer; note: null } | { key: Buffer; note: string } | null => {
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; return oneRun(`${KEY_FILE} cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`); }
    if (st.isSymbolicLink()) return oneRun(`${KEY_FILE} is a symbolic link`);
    if (!st.isFile() || st.size > 1024) return oneRun(`${KEY_FILE} is not a regular file of the expected size`);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8').trim(); } catch { return oneRun(`${KEY_FILE} cannot be read`); }
    return HEX.test(text) ? { key: Buffer.from(text, 'hex'), note: null } : oneRun(`${KEY_FILE} is not a 64 hex digit key`);
  };
  const have = read();
  if (have) return have;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = crypto.randomBytes(32);
    fs.writeFileSync(file, `${key.toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
    return { key, note: null };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return read() ?? oneRun(`${KEY_FILE} could not be created`); // another run made it first
    return oneRun(`${KEY_FILE} could not be created (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}
