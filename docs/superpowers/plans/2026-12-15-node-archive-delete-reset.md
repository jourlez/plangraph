# Archive, delete and reset for graph nodes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** plangraph can archive an extension node (reversible), delete one (hard), and reset a whole graph, each through a documented command with tests.

**Architecture:** Extension nodes are single files under `nodes/ext/`. The entity store already removes a node file when a transaction leaves its entry with empty parts (`encode` returns null, the transaction removes the file, `lib/store2/entitystore.ts` `#mutateDirs`). Archive reuses the reserved field `valid_to` (a string, validated in `lib/store2/check.ts`) plus an `archived_reason` field, through the existing field-merge path. Delete adds one store method that empties the entry. Reset is a `setup` command in the style of `setup uninstall` (confirmation, `destructive: true`).

**Tech Stack:** TypeScript on Node 26, `node:test`, the project's own CLI runner (`test/helpers/cli-fixture.ts`), Biome, knip.

## Global Constraints

- Node 26 or newer, no runtime dependencies (CONTRIBUTING.md).
- Every behavior change starts with a failing test (CONTRIBUTING.md, "Before you send a change").
- Data written by a released version must open with the next one: no stored field is renamed or made required (CONTRIBUTING.md). `valid_to` is already reserved by `docs/FORMAT.md`.
- Text from users is untrusted: sanitize with `oneLine` and fence before output (`lib/sanitize.ts`).
- Field names `[a-z][a-z0-9_]{0,31}`, values at most 2000 characters and no control character, at most 40 fields (`docs/FORMAT.md` section 13, `src/commands/ext-node.ts`).
- Claims in docs must be proven by tests or marked unverified.
- Do not bump the version: a release is the maintainer's separate step (five places, `test/packaging.test.ts`).
- Work stays on branch `feat/node-archive-delete-reset`; nothing is pushed.

## File Structure

| File | Responsibility |
|---|---|
| `lib/store2/entitystore.ts` | add `removeExtNode` and `clearExtFields` next to `setExtNode` |
| `lib/planstore.ts` | declare both in the store interface |
| `src/commands/ext-archive.ts` (new) | `record archive` |
| `src/commands/ext-delete.ts` (new) | `record delete` |
| `src/commands/reset.ts` (new) | `setup reset` |
| `src/commands/surface.ts` | register the three commands (`destructive: true` for delete and reset) |
| `src/commands/index.ts` | include the new groups if groups are listed explicitly there |
| `test/ext-node-archive.test.ts` (new) | archive behavior |
| `test/ext-node-delete.test.ts` (new) | delete behavior |
| `test/setup-reset.test.ts` (new) | reset behavior |
| `docs/FORMAT.md`, `docs/CONTRACT.md`, `README.md`, `CHANGELOG.md` | document the commands |
| `test/golden/*.txt`, `test/surface-commands.test.ts` | regenerated or extended expectations |

---

### Task 1: `record archive` (and `--undo`)

**Files:**
- Create: `src/commands/ext-archive.ts`, `test/ext-node-archive.test.ts`
- Modify: `lib/store2/entitystore.ts` (add `clearExtFields`), `lib/planstore.ts` (interface), `src/commands/surface.ts`

**Interfaces:**
- Consumes: `store.readExtNodes(): ExtNode[]`, `store.setExtNode(type, id, fields, { precheck: true }): number`, `ctx.now(): Date`.
- Produces: `store.clearExtFields(type: string, id: string, names: readonly string[], opts?: WriteOpts): number`; command `record archive TYPE ID --reason TEXT [--undo] [--dry-run]`.

Behavior: archive writes `valid_to` (UTC day, `YYYY-MM-DD`) and `archived_reason`. Archiving an archived node prints `unchanged`. `--undo` removes both fields. A node that does not exist is a usage error (exit 2). `--reason` is required for archive, not for `--undo`.

- [ ] **Step 1: Write the failing test**

```ts
// test/ext-node-archive.test.ts
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { storeProblems } from '../lib/store2/check.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';
const fieldsOf = (d: string) => readStoreAt(path.join(d, '.plangraph')).readExtNodes().find((n) => n.id === 'acme')?.fields;

test('archive sets valid_to and archived_reason; the node stays and the store is valid', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme'])).code, 0);
  const r = await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'client left']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^archived x-client\.stakeholder:acme \d{4}-\d{2}-\d{2}: client left$/m);
  const f = fieldsOf(d);
  assert.match(String(f?.valid_to), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(f?.archived_reason, 'client left');
  assert.equal(f?.name, 'Acme');
  assert.deepEqual(storeProblems(path.join(d, '.plangraph')).filter((p) => !p.warning), []);
});

test('archiving twice is unchanged; --undo restores the node exactly', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'x']);
  assert.match(out(await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'x'])), /unchanged/);
  const u = await run(d, ['record', 'archive', NODE, 'acme', '--undo']);
  assert.equal(u.code, 0, out(u));
  assert.match(out(u), /^restored x-client\.stakeholder:acme$/m);
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
});

test('archive of a missing node, a missing reason and --dry-run', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'archive', NODE, 'nope', '--reason', 'x'])).code, 2);
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  assert.equal((await run(d, ['record', 'archive', NODE, 'acme'])).code, 2);
  const dry = await run(d, ['record', 'archive', NODE, 'acme', '--reason', 'x', '--dry-run']);
  assert.equal(dry.code, 0, out(dry));
  assert.match(out(dry), /^would archive /m);
  assert.deepEqual(fieldsOf(d), { name: 'Acme' });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test test/ext-node-archive.test.ts`
Expected: FAIL, the first `run` returns a usage error for an unknown command `record archive`.

- [ ] **Step 3: Add `clearExtFields` to the store**

In `lib/store2/entitystore.ts`, directly after `setExtNode`:

```ts
  /** Removes the named fields from the extension node `type`:`id` under the store lock; returns how many files changed (0 when the node or the fields are absent). */
  clearExtFields(type: string, id: string, names: readonly string[], opts: WriteOpts = {}): number {
    if (!EXT_TYPE.test(type)) throw new TypeError('an extension node type is x-<sys>.<kind>');
    text1(id, 'an extension node id');
    if (opts.precheck) this.#extPrecheck();
    return this.#mutateDirs(['ext'], (m) => {
      const e = m.find('ext', `pg:${type}/${id}`);
      if (!e?.parts.primary) return;
      const rest = { ...e.parts.primary };
      for (const n of names) delete rest[n];
      e.parts.primary = rest;
    });
  }
```

In the same file, extract the long `precheck` line of `setExtNode` into a private method and call it from both methods (no duplicated code):

```ts
  #extPrecheck(): void {
    const top = path.join(this.#dir, 'nodes', 'ext');
    try { assertInside(this.ctx.root, top); } catch (e) { refuseWrite(e); }
    precheckTargets(this.ctx, (() => { try { return fs.lstatSync(top).isDirectory() ? [] : [top]; } catch { return [top]; } })());
  }
```

and in `setExtNode` replace the existing `if (opts.precheck) { ... }` line with `if (opts.precheck) this.#extPrecheck();`. (Open lines 374-382 first; the removed line is the one starting `if (opts.precheck) { const top = path.join(this.#dir, 'nodes', 'ext');`.)

In `lib/planstore.ts`, after the `setExtNode` declaration add:

```ts
  /** Removes the named fields from the extension node `type`:`id`; returns how many files changed. */
  clearExtFields(type: string, id: string, names: readonly string[], opts?: WriteOpts): number;
```

- [ ] **Step 4: Write the command**

```ts
// src/commands/ext-archive.ts
// plangraph record archive TYPE ID --reason TEXT [--undo] [--dry-run]: mark an extension node archived (valid_to, archived_reason) or restore it. The node and its links stay.
import { idProblem } from '../../lib/graph/files.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const EXT_TYPE = /^x-[a-z][a-z0-9-]{0,23}\.[a-z][a-z0-9-]{0,23}$/;
const BAD_VALUE = /[\u0000-\u001f\u007f-\u009f  ‪-‮⁦-⁩]/;

function recordArchive(ctx: Ctx, args: Args<{ reason?: string; undo?: boolean; 'dry-run'?: boolean }>): number {
  const [type, id] = args.positionals as [string, string];
  needBrain(ctx);
  if (!EXT_TYPE.test(type)) throw usage('TYPE is x-<sys>.<kind>, lower-case, such as x-client.stakeholder');
  if (!id || idProblem(id)) throw usage('ID is 1 to 200 characters with no control or line-break character');
  const undo = Boolean(args.values.undo), dry = Boolean(args.values['dry-run']), reason = args.values.reason;
  if (!undo && (reason === undefined || reason.trim() === '')) throw usage('give --reason TEXT (why the node is archived)');
  if (reason !== undefined && (reason.length > 2000 || BAD_VALUE.test(reason))) throw usage('the reason is longer than 2000 characters or holds a control character');
  const store = openStore(ctx), node = store.readExtNodes().find((n) => n.type === type && n.id === id);
  if (!node) throw usage(`unknown extension node ${oneLine(type, 60)}:${oneLine(id, 120)}`);
  const shown = `${oneLine(type, 60)}:${oneLine(id, 120)}`, archived = node.fields.valid_to !== undefined;
  if (undo) {
    if (!archived) { ctx.io.out(`unchanged ${shown}`); return 0; }
    if (dry) { ctx.io.out(`would restore ${shown}`); return 0; }
    store.clearExtFields(type, id, ['valid_to', 'archived_reason'], { precheck: true });
    ctx.io.out(`restored ${shown}`);
    return 0;
  }
  const day = ctx.now().toISOString().slice(0, 10);
  if (archived && node.fields.archived_reason === reason) { ctx.io.out(`unchanged ${shown}`); return 0; }
  if (dry) { ctx.io.out(`would archive ${shown} ${day}: ${oneLine(reason as string, 200)}`); return 0; }
  store.setExtNode(type, id, { valid_to: day, archived_reason: reason as string }, { precheck: true });
  ctx.io.out(`archived ${shown} ${day}: ${oneLine(reason as string, 200)}`);
  return 0;
}

export const commands: CommandMap = {
  'record archive': {
    run: recordArchive as never, positionals: [2, 2], writes: 'text', guard: 'strict',
    options: { reason: { type: 'string' }, undo: { type: 'boolean' }, 'dry-run': { type: 'boolean' } },
    summary: 'TYPE ID --reason TEXT [--undo] [--dry-run]: archive an extension node (sets valid_to and archived_reason; the node and its links stay) or restore it with --undo',
  },
};
```

Register it where `extNodeCommands` is spread in `src/commands/surface.ts` (line 320): import `{ commands as extArchiveCommands } from './ext-archive.ts'` at the top and add `...extArchiveCommands, // record archive` after `...extNodeCommands,`. (Open the file and mirror how `extNodeCommands` is imported.)

- [ ] **Step 5: Run the test to see it pass**

Run: `node --test test/ext-node-archive.test.ts`
Expected: PASS, 3 tests.

- [ ] **Step 6: Commit**

```bash
git add src/commands/ext-archive.ts src/commands/surface.ts lib/store2/entitystore.ts lib/planstore.ts test/ext-node-archive.test.ts
git commit -m "feat: record archive marks an extension node archived and --undo restores it"
```

---

### Task 2: `record delete`

**Files:**
- Create: `src/commands/ext-delete.ts`, `test/ext-node-delete.test.ts`
- Modify: `lib/store2/entitystore.ts` (add `removeExtNode`), `lib/planstore.ts`, `src/commands/surface.ts`

**Interfaces:**
- Consumes: `store.readExtNodes()`, `store.readKind('link', { defaults: false })` (rows with `to` and `to_type`), `emptyParts()` inside `entitystore.ts`.
- Produces: `store.removeExtNode(type, id, opts?): number`; command `record delete TYPE ID [--dry-run]`, `destructive: true`.

Behavior: removes the node's file. Refuses (exit 2) when another row links to it, listing up to 10 sources, so no dangling link is created. Outbound links live in the node's own file and go with it. A missing node is a usage error.

- [ ] **Step 1: Write the failing test**

```ts
// test/ext-node-delete.test.ts
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';
import { readTree } from './helpers/plan-dir.ts';
import { readStoreAt } from '../lib/planstore.ts';
import { storeProblems } from '../lib/store2/check.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';
const extFiles = (d: string): string[] => Object.keys(readTree(path.join(d, '.plangraph'))).filter((k) => k.startsWith('nodes/ext/'));

test('delete removes the node file and leaves a valid store', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  assert.equal(extFiles(d).length, 1);
  const r = await run(d, ['record', 'delete', NODE, 'acme']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /^deleted x-client\.stakeholder:acme \(1 file\)$/m);
  assert.equal(extFiles(d).length, 0);
  assert.deepEqual(readStoreAt(path.join(d, '.plangraph')).readExtNodes(), []);
  assert.deepEqual(storeProblems(path.join(d, '.plangraph')).filter((p) => !p.warning), []);
});

test('delete refuses while another node links to it, and --dry-run changes nothing', async () => {
  const d = await fixture();
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  await run(d, ['record', 'node', NODE, 'beta', '--set', 'name=Beta', '--link', `relates_to=pg:${NODE}/acme`]);
  const r = await run(d, ['record', 'delete', NODE, 'acme']);
  assert.equal(r.code, 2, out(r));
  assert.match(out(r), /still linked from/);
  assert.equal(extFiles(d).length, 2);
  const dry = await run(d, ['record', 'delete', NODE, 'beta', '--dry-run']);
  assert.equal(dry.code, 0, out(dry));
  assert.match(out(dry), /^would delete /m);
  assert.equal(extFiles(d).length, 2);
});

test('delete of a missing node is a usage error', async () => {
  const d = await fixture();
  assert.equal((await run(d, ['record', 'delete', NODE, 'nope'])).code, 2);
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test test/ext-node-delete.test.ts`
Expected: FAIL, `record delete` is an unknown command.

- [ ] **Step 3: Add `removeExtNode`**

In `lib/store2/entitystore.ts`, after `clearExtFields`:

```ts
  /** Removes the extension node `type`:`id` (its file and its own outbound links); returns how many files changed (0 when it is absent). */
  removeExtNode(type: string, id: string, opts: WriteOpts = {}): number {
    if (!EXT_TYPE.test(type)) throw new TypeError('an extension node type is x-<sys>.<kind>');
    text1(id, 'an extension node id');
    if (opts.precheck) this.#extPrecheck();
    return this.#mutateDirs(['ext'], (m) => { const e = m.find('ext', `pg:${type}/${id}`); if (e) e.parts = emptyParts(); });
  }
```

In `lib/planstore.ts` add the matching declaration after `clearExtFields`.

- [ ] **Step 4: Write the command**

```ts
// src/commands/ext-delete.ts
// plangraph record delete TYPE ID [--dry-run]: remove an extension node (hard). Refused while another row links to it. Archive keeps the node: record archive.
import { idProblem } from '../../lib/graph/files.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const EXT_TYPE = /^x-[a-z][a-z0-9-]{0,23}\.[a-z][a-z0-9-]{0,23}$/;

function recordDelete(ctx: Ctx, args: Args<{ 'dry-run'?: boolean }>): number {
  const [type, id] = args.positionals as [string, string];
  needBrain(ctx);
  if (!EXT_TYPE.test(type)) throw usage('TYPE is x-<sys>.<kind>, lower-case, such as x-client.stakeholder');
  if (!id || idProblem(id)) throw usage('ID is 1 to 200 characters with no control or line-break character');
  const store = openStore(ctx), shown = `${oneLine(type, 60)}:${oneLine(id, 120)}`;
  if (!store.readExtNodes().some((n) => n.type === type && n.id === id)) throw usage(`unknown extension node ${shown}`);
  const from = (store.readKind('link', { defaults: false }) as Array<Record<string, unknown>>)
    .filter((l) => l.to === id && l.to_type === type && !(l.from === id && l.from_type === type))
    .map((l) => `${oneLine(l.from_type, 60)}:${oneLine(l.from, 120)}`);
  if (from.length) throw usage(`${shown} is still linked from ${from.slice(0, 10).join(', ')}${from.length > 10 ? `, and ${from.length - 10} more` : ''}: remove those links first, or archive it with plangraph record archive`);
  if (args.values['dry-run']) { ctx.io.out(`would delete ${shown} (1 file)`); return 0; }
  const n = store.removeExtNode(type, id, { precheck: true });
  ctx.io.out(`deleted ${shown} (${n} file${n === 1 ? '' : 's'})`);
  return 0;
}

export const commands: CommandMap = {
  'record delete': {
    run: recordDelete as never, positionals: [2, 2], writes: 'text', guard: 'strict', destructive: true, options: { 'dry-run': { type: 'boolean' } },
    summary: 'TYPE ID [--dry-run]: delete an extension node and its own links; refused while another row links to it (record archive keeps the node)',
  },
};
```

Register it in `src/commands/surface.ts` the same way as Task 1 (`...extDeleteCommands,`).

- [ ] **Step 5: Run the test to see it pass**

Run: `node --test test/ext-node-delete.test.ts`
Expected: PASS, 3 tests. If the second test's link row has a different `from`/`to_type` shape than assumed, print `store.readKind('link', { defaults: false })` in the test, adjust the filter in `recordDelete` to the real field names, and keep the test.

- [ ] **Step 6: Commit**

```bash
git add src/commands/ext-delete.ts src/commands/surface.ts lib/store2/entitystore.ts lib/planstore.ts test/ext-node-delete.test.ts
git commit -m "feat: record delete removes an extension node and refuses while it is linked"
```

---

### Task 3: `setup reset`

**Files:**
- Create: `src/commands/reset.ts`, `test/setup-reset.test.ts`
- Modify: `src/commands/surface.ts` (`destructive: true`), `src/commands/index.ts` if groups are listed

**Interfaces:**
- Consumes: `confirmed`-style logic from `src/commands/uninstall.ts` (copy the three-line pattern: `--yes`, or a typed `y` on a terminal, else keep), `precheckTargets`, `refuseWrite`, `rel` from `./shared.ts`.
- Produces: command `setup reset [--yes] [--config]`.

Behavior: removes the plan content and the derived files from the graph directory: `nodes/`, `events/`, `runs/`, `schedules/`, `meta.jsonl`, `cache/`, `plangraph.sqlite*`, `.txn/`. Keeps `format.json`, `config.json` (unless `--config`, which also removes `config.json`) and `.gitignore`. Without `--yes` on a non-terminal it removes nothing and says so. It prints one `removed` line per path.

- [ ] **Step 1: Write the failing test**

```ts
// test/setup-reset.test.ts
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, made, run } from './helpers/cli-fixture.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const NODE = 'x-client.stakeholder';

test('without --yes on a non-terminal nothing is removed', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  const r = await run(d, ['setup', 'reset']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /kept .*pass --yes/);
  assert.ok(fs.existsSync(path.join(dir, 'nodes')));
});

test('--yes removes the plan content and derived files and keeps format and config', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  await run(d, ['record', 'node', NODE, 'acme', '--set', 'name=Acme']);
  await run(d, ['maintain', 'build']);
  const r = await run(d, ['setup', 'reset', '--yes']);
  assert.equal(r.code, 0, out(r));
  for (const gone of ['nodes', 'events', 'runs', 'schedules', 'meta.jsonl', 'cache']) assert.equal(fs.existsSync(path.join(dir, gone)), false, gone);
  assert.equal(fs.readdirSync(dir).some((n) => n.startsWith('plangraph.sqlite')), false);
  assert.ok(fs.existsSync(path.join(dir, 'format.json')));
  assert.ok(fs.existsSync(path.join(dir, 'config.json')));
});

test('--config also removes config.json; a second reset is a no-op; init works afterwards', async () => {
  const d = await fixture(), dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'reset', '--yes', '--config'])).code, 0);
  assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
  const again = await run(d, ['setup', 'reset', '--yes']);
  assert.equal(again.code, 0, out(again));
  assert.match(out(again), /nothing to remove/);
  const init = await run(d, ['setup', 'init']);
  assert.equal(init.code, 0, out(init));
  assert.equal((await run(d, ['check'])).code, 0);
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test test/setup-reset.test.ts`
Expected: FAIL, `setup reset` is an unknown command.

- [ ] **Step 3: Write the command**

```ts
// src/commands/reset.ts
// plangraph setup reset [--yes] [--config]: wipe the plan content of the graph directory (nodes, events, runs, schedules, meta) and the derived files; keep format.json and, unless --config, config.json.
import fs from 'node:fs';
import path from 'node:path';
import { precheckTargets, refuseWrite, rel } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const PLAN = ['nodes', 'events', 'runs', 'schedules', 'meta.jsonl'] as const;
const DERIVED = ['cache', '.txn'] as const;

function confirmed(ctx: Ctx, yes: boolean): boolean {
  if (yes) return true;
  if (!ctx.stdin.isTTY) return false;
  ctx.io.out('this removes every node, event, run and schedule of the graph; type y to confirm, anything else to keep them:');
  return ctx.stdin.readTty().trim().toLowerCase() === 'y';
}

function reset(ctx: Ctx, args: Args<{ yes?: boolean; config?: boolean }>): number {
  const withConfig = Boolean(args.values.config);
  const names = [...PLAN, ...DERIVED, ...(withConfig ? ['config.json'] : [])];
  const sqlite = fs.existsSync(ctx.dir) ? fs.readdirSync(ctx.dir).filter((n) => n.startsWith('plangraph.sqlite')) : [];
  const present = [...names, ...sqlite].filter((n) => fs.existsSync(path.join(ctx.dir, n)));
  if (!present.length) { ctx.io.out(`nothing to remove in ${rel(ctx, ctx.dir)}`); return 0; }
  if (!confirmed(ctx, Boolean(args.values.yes))) {
    ctx.io.out(`kept ${present.join(', ')} in ${rel(ctx, ctx.dir)} (pass --yes to wipe the graph)`);
    return 0;
  }
  precheckTargets(ctx, present.map((n) => path.join(ctx.dir, n)));
  for (const n of present) {
    try { fs.rmSync(path.join(ctx.dir, n), { recursive: true, force: true }); } catch (e) { refuseWrite(e); }
    ctx.io.out(`removed ${rel(ctx, path.join(ctx.dir, n))}`);
  }
  return 0;
}

export const commands: CommandMap = {
  'setup reset': {
    run: reset as never, positionals: [0, 0], writes: 'file', guard: 'none', destructive: true,
    options: { yes: { type: 'boolean' }, config: { type: 'boolean' } },
    summary: '[--yes] [--config]: wipe the graph (nodes, events, runs, schedules, meta, cache, index); keeps format.json and config.json unless --config; run plangraph setup init afterwards',
  },
};
```

If `ctx.stdin.readTty` is not the method name in `src/context.ts`, use the one `uninstall.ts` uses on line 58-62 (open it and mirror exactly).

Register it in `src/commands/surface.ts` next to `'setup uninstall'` (`...resetCommands,`), and open `src/commands/index.ts` to confirm whether groups are listed there.

- [ ] **Step 4: Run the test to see it pass**

Run: `node --test test/setup-reset.test.ts`
Expected: PASS, 3 tests. The third test is the real proof that a reset graph is usable: if `setup init` refuses an existing directory or `check` fails, change `reset` to also remove `format.json` when `--config` is given and make the test assert `init` recreates it.

- [ ] **Step 5: Commit**

```bash
git add src/commands/reset.ts src/commands/surface.ts test/setup-reset.test.ts
git commit -m "feat: setup reset wipes the graph after confirmation"
```

---

### Task 4: Surface, goldens and documentation

**Files:**
- Modify: `test/surface-commands.test.ts`, `test/golden/explain.txt` (and any golden the suite names), `test/alignment.test.ts` if it lists commands, `docs/FORMAT.md` (section 13), `docs/CONTRACT.md` (table near line 252), `README.md` (tables near lines 468 and 496, the "destructive" row near line 534, the command count the readme test names), `CHANGELOG.md`

- [ ] **Step 1: Run the suites that enumerate commands**

Run: `node --test test/surface-commands.test.ts test/alignment.test.ts test/golden.test.ts test/readme.test.ts test/json-envelope.test.ts`
Expected: FAIL, naming the three new commands (missing from a list, a golden, the README count or the risk table). Fix each failure in Steps 2 to 4.

- [ ] **Step 2: Regenerate the goldens and review them by eye**

Run: `UPDATE_GOLDEN=1 node --test test/golden.test.ts` (on Windows PowerShell: `$env:UPDATE_GOLDEN='1'; node --test test/golden.test.ts`), then `git diff test/golden` and confirm the only changes are the three new command lines in `explain.txt` and any usage golden.
Expected: diff shows only additions for `record archive`, `record delete`, `setup reset`.

- [ ] **Step 3: Update the documents**

Add to `docs/CONTRACT.md` after the `record node` row:

```
| `record archive TYPE ID --reason TEXT [--undo] [--dry-run]` | archive an extension node (valid_to, archived_reason) or restore it | 0, 2 for an unknown node or a missing reason |
| `record delete TYPE ID [--dry-run]` | delete an extension node and its own links | 0, 2 while another row links to it or the node is unknown |
| `setup reset [--yes] [--config]` | wipe the graph (nodes, events, runs, schedules, meta, cache, index) | 0 |
```

Add the same three commands to the README command tables in the style of the neighbouring rows, move `record delete` and `setup reset` into the `file, destructive` risk row, and add to `docs/FORMAT.md` section 13 one paragraph: archived extension nodes carry the reserved field `valid_to` and `archived_reason`; `record delete` removes the file and refuses while it is linked; `setup reset` keeps `format.json` and `config.json` by default. Add a `CHANGELOG.md` entry under a new "Unreleased" heading.

- [ ] **Step 4: Run the suites again**

Run: `node --test test/surface-commands.test.ts test/alignment.test.ts test/golden.test.ts test/readme.test.ts test/json-envelope.test.ts test/docs-examples.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "docs: document record archive, record delete and setup reset"
```

---

### Task 5: Full gate

- [ ] **Step 1: Run the project's gate**

Run: `npm run bulletproof:check`
Expected: lint, typecheck and the whole test suite pass. Fix every finding in the new code; do not edit unrelated files.

- [ ] **Step 2: Run the remaining gates named in CONTRIBUTING.md**

Run: `npm run knip` then `npm run validate:plugin` then `bash test/smoke.sh`
Expected: no unused exports or files (both new store methods are used by commands), plugin layout valid, smoke passes.

- [ ] **Step 3: Check coverage floors**

Run: `npm run test:coverage`
Expected: the floors in `scripts/test-coverage.ts` still pass; if a floor for the new files is missing, add tests rather than lowering a floor.

- [ ] **Step 4: Prove the use case**

In a project graph directory run `plangraph record delete x-jira.issue SE-779 --dry-run`, then without `--dry-run`, then `plangraph check` and expect the three errors from the earlier probe to be gone.

- [ ] **Step 5: Report**

State the test counts and the gate output, list the files changed, and leave the branch unpushed and the version unchanged for the maintainer's release step.

---

## Self-Review

1. **Spec coverage:** delete (Task 2), archive and restore (Task 1), full reset (Task 3), docs and goldens (Task 4), gate and the real use case (Task 5). The owner's three verbs are all covered.
2. **Placeholders:** the only open items are verifications the code itself decides, each with a concrete instruction and expected result (link row shape in Task 2 Step 5, `readTty` name in Task 3 Step 3, whether `init` works after reset in Task 3 Step 4).
3. **Type consistency:** `clearExtFields` and `removeExtNode` have the same signatures in `entitystore.ts`, `planstore.ts` and the commands; command names are `record archive`, `record delete`, `setup reset` everywhere.
