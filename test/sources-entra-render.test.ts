// lib/sources/entra/render-signin.ts: the "Production native sign-in clients" tables regenerated from rows only, tested on the acme directories.
import test from 'node:test';
import assert from 'node:assert/strict';
import { entraSource, renderSignin } from '../lib/sources/entra/index.ts';
import type { SigninRows } from '../lib/sources/entra/index.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { acmeWorld, ctx } from './sources-entra-world.ts';

async function acmeRows(): Promise<SigninRows> {
  const w = acmeWorld(), sink = memorySink(), src = entraSource(w.deps);
  for (const u of await src.plan(ctx)) await src.load(u, sink, ctx);
  return { directory: sink.rows('directory'), app_registration: sink.rows('app_registration'), user_flow: sink.rows('user_flow'), edge: sink.rows('edge') };
}

const PROD = `## Production native sign-in clients

### Acme Help

Tenant \`590974f5-c967-405f-a51a-985d6ed0a9d0\`, customer, brand acme-help.

| App | Client id | Redirect URI hosts | Flows |
|---|---|---|---|
| Acme Help Help Desk | \`a82ad590-0c9e-4125-a227-4a4338f1e35c\` | \`desk.acme-help.example\` (custom-domain) | Acme Help sign-up and sign-in |
| Acme Help Web | \`82f7d82d-af14-4bea-ab87-0afb0164d689\` | \`app.acme-help.example\` (custom-domain) | Acme Help sign-up and sign-in |

### Acme Retail

Tenant \`d0c9cb9d-6856-41a0-a2c7-c0fc1c705f9f\`, customer, brand acme-retail.

| App | Client id | Redirect URI hosts | Flows |
|---|---|---|---|
| Acme Retail Mobile | \`5fa81dcd-96ef-486c-aef1-acf51df32a4d\` | \`acme.acme-retail\` (other) | Acme Retail sign-up and sign-in |
| Acme Retail Web | \`b3f0ee47-2b9f-4719-afa5-c5acc6869eed\` | \`app.acme-retail.example\` (custom-domain) | Acme Retail sign-up and sign-in |

### Acme Wholesale

Tenant \`80a9efb9-568d-4957-afb7-e953e677b61f\`, customer, brand acme-wholesale.

| App | Client id | Redirect URI hosts | Flows |
|---|---|---|---|
| Acme Wholesale Web | \`16764db0-88bf-4886-a564-9a2e603197a7\` | \`app.acme-wholesale.example\` (custom-domain) | Acme Wholesale sign-up and sign-in |
`;

test('the production tables for the acme directories are exactly the expected markdown', async () => {
  assert.equal(renderSignin(await acmeRows()), PROD);
});

test('env null shows every directory, including the test ones with localhost redirects', async () => {
  const md = renderSignin(await acmeRows(), { env: null });
  assert.match(md, /### Acme Retail Test\n/);
  assert.match(md, /### Acme Sandbox\n/);
  assert.match(md, /`app\.acme-retail-test\.example` \(custom-domain\)<br>`localhost:5173` \(other\)/);
  assert.equal(renderSignin(await acmeRows(), { env: 'nonprod' }).includes('### Acme Retail\n'), false);
});

test('the same rows give the same text, in any row order, and the rows are not changed', async () => {
  const rows = await acmeRows(), before = JSON.stringify(rows);
  const reversed: SigninRows = { directory: [...rows.directory].reverse(), app_registration: [...rows.app_registration].reverse(), user_flow: [...rows.user_flow].reverse(), edge: [...rows.edge].reverse() };
  assert.equal(renderSignin(reversed), renderSignin(rows));
  assert.equal(JSON.stringify(rows), before);
});

test('a gone app or flow, and a retired directory, do not appear', async () => {
  const rows = await acmeRows();
  const gone = '2026-12-20T00:00:00.000Z';
  const apps = rows.app_registration.map((a) => (a.display_name === 'Acme Retail Mobile' ? { ...a, gone } : a));
  const flows = rows.user_flow.map((f) => (f.name === 'Acme Wholesale sign-up and sign-in' ? { ...f, gone } : f));
  const dirs = rows.directory.map((d) => (d.name === 'Acme Help' ? { ...d, status: 'retired' } : d));
  const md = renderSignin({ ...rows, app_registration: apps, user_flow: flows, directory: dirs });
  assert.ok(!md.includes('Acme Retail Mobile'));
  assert.ok(!md.includes('Acme Help'));
  assert.match(md, /Acme Wholesale Web.*\| - \|/);
});

test('apps that only expose an API are not clients; a directory with none says so; no directory matching says so', async () => {
  const rows = await acmeRows();
  assert.ok(!renderSignin(rows).includes('Acme Retail API'));
  assert.match(renderSignin({ ...rows, app_registration: [] }), /_No sign-in clients\._/);
  assert.equal(renderSignin({ ...rows, directory: [] }), '## Production native sign-in clients\n\n_No directories with env prod._\n');
  assert.equal(renderSignin({ ...rows, directory: [] }, { title: 'Clients', env: null }), '## Clients\n\n_No directories._\n');
});

test('cell text is escaped so a pipe or a line break in a name cannot break the table', async () => {
  const rows = await acmeRows();
  const apps = rows.app_registration.map((a) => (a.display_name === 'Acme Retail Web' ? { ...a, display_name: 'Web | beta\nnew' } : a));
  assert.match(renderSignin({ ...rows, app_registration: apps }), /\| Web \\\| beta new \| `b3f0ee47/);
});

test('an unreadable directory is shown as not read', async () => {
  const rows = await acmeRows();
  const dirs = rows.directory.map((d) => (d.name === 'Acme Retail' ? { ...d, readable: false } : d));
  assert.match(renderSignin({ ...rows, directory: dirs }), /customer, brand acme-retail, not read\./);
});
