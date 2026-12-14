// Large-graph copies for the owner-question benchmark (Task 12b). Local only: no model, no network. A graph is COPIED into a directory under the system temp
// directory, never edited in place: the source must sit under the graph directory the owner named, the destination may not sit inside the source, inside
// this repository or outside the temp directory, and the source tree is hashed before and after the copy (a changed hash is an error).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContext } from '../../src/context.ts';
import { modelFromDb } from '../../src/commands/shared.ts';
import { PLUGIN_DIR } from './run.ts';

const real = (p: string): string => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); } };
const inside = (child: string, parent: string): boolean => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/** SHA-256 over every relative path, its type and its bytes (symlinks by target), in sorted order: equal hashes mean an identical tree. mtimes are not part of it. */
export function treeHash(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name), rel = path.relative(dir, p);
      if (e.isSymbolicLink()) h.update(`l\0${rel}\0${fs.readlinkSync(p)}\0`);
      else if (e.isDirectory()) { h.update(`d\0${rel}\0`); walk(p); }
      else if (e.isFile()) h.update(`f\0${rel}\0`).update(fs.readFileSync(p)).update('\0');
    }
  };
  walk(dir);
  return h.digest('hex');
}

/** Throws unless `source` is inside `allowedRoot` and `dest` is a temp-directory path outside the source, the repository and the allowed root. */
export function assertCopyPaths(source: string, dest: string, allowedRoot: string, repo: string = PLUGIN_DIR): void {
  const s = real(source), d = path.resolve(dest), root = real(allowedRoot), tmp = real(os.tmpdir());
  if (!inside(s, root)) throw new Error('the source graph is not under the graph directory you named');
  if (inside(d, s) || inside(s, d)) throw new Error('the destination and the source graph overlap');
  if (inside(d, real(repo))) throw new Error('the destination is inside the plangraph repository');
  if (inside(d, root) || !inside(real(path.dirname(d)), tmp)) throw new Error('the destination must be a new directory under the temp directory and outside the graph directory you named');
}

/** Copy the graph directory `source` (for example `<project>/.plangraph`) to `<dest>/.plangraph`; returns the copy's path. The source tree is byte-identical afterwards or this throws. */
export function copyGraph(source: string, dest: string, allowedRoot: string, repo: string = PLUGIN_DIR): string {
  assertCopyPaths(source, dest, allowedRoot, repo);
  const before = treeHash(source), target = path.join(dest, path.basename(source));
  if (fs.existsSync(target)) throw new Error('the destination already holds a graph directory');
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true });
  if (treeHash(source) !== before) throw new Error('the source graph changed during the copy');
  return target;
}

/** The graph of the built workspace `ws` as one markdown document (what the baseline arm reads): one line per ticket with owner, sprint, epic, points, status and blockers. */
export function graphMarkdown(ws: string): string {
  const model = modelFromDb(makeContext({ cwd: ws }));
  const lines = ['# Project graph', '', '## Tickets', ''];
  for (const key of [...model.tickets.keys()].sort()) {
    const t = model.tickets.get(key), s = model.sched.get(key), needs = (model.prods.get(key) ?? []).slice().sort();
    lines.push(`- ${key} owner=${s?.owner ?? 'none'} sprint=${s?.sprint ?? 'none'} epic=${t?.epic ?? 'none'} sp=${t?.sp ?? 'none'} status=${t?.jira_status || 'none'} blocked_by=${needs.join(',') || 'none'}`);
  }
  return `${lines.join('\n')}\n`;
}
