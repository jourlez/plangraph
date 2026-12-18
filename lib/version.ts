// The version of this plangraph, read from the package.json that ships beside lib/, and a comparison of two release versions. Unknown (a copy without
// package.json) reads as '0.0.0', never as newer than anything: a graph is then never called "newer than this plangraph" on a guess.
import fs from 'node:fs';
import path from 'node:path';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** True when `v` is a release version (X.Y.Z or X.Y.Z-pre). */
export const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && SEMVER.test(v);

/** The `version` of `<root>/package.json`, or '0.0.0' when there is none or it is not a release version. */
export function versionOf(root: string): string {
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown }).version;
    return isVersion(v) ? v : '0.0.0';
  } catch { return '0.0.0'; }
}

/** The release version of this plangraph (X.Y.Z). */
export const TOOL_VERSION: string = versionOf(path.join(import.meta.dirname, '..'));

const numbers = (v: string): number[] => (v.split('-')[0] as string).split('.').map(Number);

/** Negative, 0 or positive as `a` is older than, equal to or newer than `b` (two release versions; a pre-release sorts below its release). */
export function compareVersions(a: string, b: string): number {
  const pa = numbers(a), pb = numbers(b);
  for (let i = 0; i < 3; i++) { const d = (pa[i] as number) - (pb[i] as number); if (d !== 0) return d; }
  return Number(!a.includes('-')) - Number(!b.includes('-'));
}
