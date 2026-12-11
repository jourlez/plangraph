// A temp git repository with module signals (a pnpm workspace with two packages), and a snapshot of everything bootstrap must leave alone.
import fs from 'node:fs';
import path from 'node:path';
import { git, tmp } from './hook-world.ts';

export function wsRepo(extra: Record<string, string> = {}): string {
  const root = tmp();
  git(root, 'init', '-q', '-b', 'main');
  const files: Record<string, string> = { 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n', 'apps/web/package.json': '{"name":"web"}\n', 'apps/web/a.ts': 'export {};\n', 'packages/core/package.json': '{"name":"core"}\n', 'packages/core/b.ts': 'export {};\n', ...extra };
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); }
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
  return root;
}

/** path -> content of every file outside .git and .plangraph, plus .git/config and the hooks directory listing. */
export function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name), rel = path.relative(root, p);
      if (rel === '.git' || rel === '.plangraph') continue;
      if (e.isDirectory()) { out.set(`${rel}/`, ''); walk(p); } else out.set(rel, e.isSymbolicLink() ? `-> ${fs.readlinkSync(p)}` : fs.readFileSync(p, 'latin1'));
    }
  };
  walk(root);
  out.set('.git/config', fs.readFileSync(path.join(root, '.git', 'config'), 'latin1'));
  out.set('.git/hooks', fs.readdirSync(path.join(root, '.git', 'hooks')).sort().join(','));
  return out;
}
