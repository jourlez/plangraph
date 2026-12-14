// The GitHub repository a checkout's `origin` remote names, as OWNER/NAME, or null (no remote, not github.com, or a name that fails REPO_RE).
// Used only to print the exact `setup connect github --repo` line; it never trusts or reads anything.
import { execFileSync } from 'node:child_process';
import { REPO_RE } from './trust.ts';

/** OWNER/NAME of a github.com remote URL (https, ssh or scp form), or null. */
export function githubRepoOfUrl(url: string): string | null {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  const repo = m ? `${m[1]}/${m[2]}` : null;
  return repo !== null && REPO_RE.test(repo) && !repo.includes('..') ? repo : null;
}

/** The repository of `origin` in the checkout at `root`, or null. Read-only: `git config --get remote.origin.url`. */
export function originRepo(root: string): string | null {
  try {
    return githubRepoOfUrl(execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }));
  } catch { return null; }
}
