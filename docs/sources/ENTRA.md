# Entra source (`lib/sources/entra`)

Reads one Microsoft Entra tenant (a directory) read-only and drafts history rows (`docs/HISTORY.md`): `directory`, `app_registration`, `user_flow`, `access_policy` and the edges `in`, `attached_to` and `uses`. The unit is a tenant. Access, trust and the token come from `lib/fetch/az.ts` (`docs/AZURE.md`); this source only calls `get` on a client bound to one `entra:TENANT` proof.

## What is read

| Endpoint (Graph) | Rows it feeds | Access it needs |
|---|---|---|
| `v1.0/organization` (and `v1.0/domains` when the organization answer lists none) | `directory`: tenant id, name, domains, tenant type (`CIAM` or B2C is `customer`, else `workforce`) | Organization.Read.All |
| `beta/applications?$select=...` | `app_registration`: client id, name, sign-in audience, redirect URIs, native-auth setting, exposed API scopes, identifier URIs, requested resources (counts), created | Application.Read.All |
| `v1.0/applications?$select=id&$expand=owners($select=id,displayName)` | `entra.owners` (person ids through `ctx.person`) | Application.Read.All with directory read |
| `v1.0/servicePrincipals?$select=...` | `service_principal_enabled`, `assignment_required` | Application.Read.All |
| `v1.0/oauth2PermissionGrants` | `permissions` (consented scopes as `<resource app name>:<scope>`) | DelegatedPermissionGrant.Read.All |
| `v1.0/identity/authenticationEventsFlows` (and `beta/.../{id}` for a flow whose list answer has no application condition) | `user_flow`: name, type, attached apps | EventListener.Read.All |
| `v1.0/identity/conditionalAccess/policies` | `access_policy`: name, state, target summary, conditions, grant controls | Policy.Read.All |
| `v1.0/applications/$count` | reconciliation only | Application.Read.All |

Every select list leaves out credential fields, and the client refuses a request whose `$select` names one.

## What is never read or stored

Client secrets, certificates, key credentials and tokens. Because `passwordCredentials` and `keyCredentials` cannot be selected, credential counts and expiry dates are not available through this client and are not recorded. Conditional access user, group and role ids are counted, not stored; only keywords (`All`, `None`, `GuestsOrExternalUsers`) and application ids are kept.

## Row mapping

- Ids: `entra:<tenant id>` (directory), `entra:<client id>` (app), `entra:<flow id>`, `entra:<policy id>`. `src` is `{system: "entra", tenant, native_id}`.
- `directory.brand` and `env` are declared by the caller in `EntraTenant` (the tenant does not say them). `status` defaults to `active`. When the organization endpoint is denied the directory is written with `readable: false` and the declared label as its name.
- `app_registration.role`: the declared role (`EntraTenant.roles[clientId]`) wins; otherwise `api` when the app exposes an enabled scope, `native` with native auth or a public-client redirect, `spa`, `web`, `system` (no redirect, requests permissions), else absent. `client_type`: `public`, `spa` or `web`.
- `redirect_uris[].host_kind` is the schema enum, from the URI text alone (`lib/sources/entra/classify.ts`): `front-door` (azurefd.net), `preview` (a default platform name such as azurestaticapps.net or azurewebsites.net), `custom-domain` (any other host name), `other` (localhost, loopback or numeric address, custom scheme such as `msauth://`). The environment each host name says it serves (`prod`, `qa`, `dev`, `localhost`, `other`) is in the row extension `entra.redirects[] {uri, platform, env}`; rules in order: localhost, not http(s) or numeric is other, a dev word in a host label is dev, a test word is qa, a platform default name is other, every remaining host name is prod.
- Extensions on app rows: `entra.api_scopes`, `entra.identifier_uris`, `entra.requested_resources`, `entra.owners`, `entra.object_id`, `entra.redirects`. On directories: `entra.domains`, `entra.tenant_type`, `entra.created`. On flows: `entra.identity_providers`, `entra.attributes`, `entra.priority`, `entra.include_all_applications` (a flow that names every app gets no per-app edge). On policies: `entra.conditions`, `entra.grant_controls`.
- Edges (all `declared`, the source says so): `in` from each app, flow and policy to its directory; `attached_to` from an app to a flow that lists it. `uses` from a repo to an app comes only from `EntraDeps.repoHints`: a redirect host in `hosts` is `deterministic`; a display name equal to exactly one repo name in `repos` is `inferred` with `name_match` evidence; localhost and custom-scheme redirects never map by host. Edges carry no time, so two loads give identical rows.

## Load, reconcile, gone

`load(unit, sink, ctx)` writes one batch per kind. A batch is `complete` only when its list was read completely. After the write, rows of this tenant (found through the `in` edges already stored) that the tenant no longer returns are marked gone with `sink.markGone`, only for a kind that was read completely; a partial or denied list never marks anything gone. `SourceRun.fetched` counts the entity rows written; `expected` is 1 (directory) + the `applications/$count` + the flows and policies listed, and is absent when any of those could not be read, so a lost application on a page fails reconciliation.

## Denied and failed endpoints

A 400, 401, 403 or 404 from an endpoint becomes an `access` open item in `SourceRun.openItems` (`subject` `entra:<tenant>#<endpoint>`, `needs` the access in the table above); other failures (network, rate limit) go to `SourceRun.errors`. Either way that list counts as not read. An error that is not an `AzError` is a bug and is thrown. CIAM tenants use authentication events flows; the B2C user-flow endpoints answer 400 or 403 there and are not called.

## Use

```ts
const source = entraSource({ tenants: [{ tenant, label, brand, env: 'prod' }], client: (t) => azRunner(proofFor(`entra:${t}`), azDeps) });
for (const unit of await source.plan(ctx)) await source.load(unit, sink, ctx);
```

`renderSignin(rows, { env: 'prod' })` (`render-signin.ts`) turns rows alone (`directory`, `app_registration`, `user_flow`, `edge`) into the "Production native sign-in clients" tables: per directory, the apps that sign people in (a redirect URI or native auth), their client id, the redirect URI hosts with `host_kind` and the flows they are attached to. Gone rows and retired directories are left out; the output is the same for any row order.

## Tests

`test/sources-entra-*.test.ts`: classification, the acme directories through the real client with a fake fetch (`test/sources-entra-world.ts`), the recorded Graph shapes and error bodies, the renderer.
