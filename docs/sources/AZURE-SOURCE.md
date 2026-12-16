# Azure source (lib/sources/azure)

Reads one Azure subscription at a time, read-only, and hands drafts of the history kinds `account`, `resource` and `edge` to a sink. It is built on `lib/fetch/az.ts` (`azRunner`: GET only, https only, secret paths refused, bound to one trusted `azure:SUBSCRIPTION`); it never starts a process, never holds a token and never touches storage. Trust, consent and the login model are in `docs/AZURE.md`; the access each call needs comes from `docs/superpowers/specs/2026-12-15-source-capability-probe.md`.

## API

```ts
import { azureSource } from './lib/sources/azure/index.ts';

const source = azureSource({
  subscriptions: async () => ['<guid>', ...],           // the trusted azure: targets
  client: (subscriptionId) => azRunner(proveTrusted(`azure:${subscriptionId}`), deps),
  envRules: [{ match: 'group', pattern: '^rg-prod', env: 'prod' }],   // optional, decide first
  resolveRepo: (hint) => repoIdForName(hint),           // optional: bare tag value -> repo id or null
  repoIdOf: (ref) => '...',                             // optional: repo id of a repository URL
  concurrency: 4,                                       // optional: apps read at once
});
await source.plan(ctx);                 // SourceUnit[] = one per subscription (GUID, lower-case, sorted)
await source.load(unit, sink, ctx);     // SourceRun
```

`azureResourceId(account, name)` and `azureAccountId(account)` build the row ids (`azure:<subscription guid>/<name>`, `azure:<subscription guid>`).

## What a load does

Per subscription (the load unit):

1. `GET /subscriptions/{id}` for the display name, state and tenant (optional; the account is recorded under its id if it fails).
2. `GET /subscriptions/{id}/resources?$expand=createdTime,changedTime,provisioningState`, all pages (`nextLink`). Only the whitelisted top-level fields of each entry are read; `properties` of a generic resource are never copied.
3. For each web site (not slots): the site, `config/web`, `sourcecontrols/web`; for function apps also `functions` and Monitor `FunctionExecutionCount` for the last 30 days. Slots, plans, databases, vaults and the rest come from the list alone.
4. Writes the account, the resources and the edges, then reconciles gone rows.

## Rows

| Kind | Id | Content |
|---|---|---|
| `account` | `azure:<sub>` | provider, name (display name, else the id), `account_kind: subscription`, `readable`, `reason`, `last_attempt`; state under `x["azure.state"]`; tenant in `src.tenant` |
| `resource` | `azure:<sub>/<name>` | type (usual casing), kind, location, sku name, tags, resource group, state (site state, else provisioning state), `last_modified`, `env`, `env_rule`, `identity` (type only), `access` |
| `resource`, apps | same | `runtime`, `hostnames`, `service_plan`, `deploy_slots`, `config`, `functions`, `metrics` |
| `edge` | `<type>\|<from>\|<to>` | `in` (child to parent, app to plan), `deployed_as` (repo to app) |

Extensions under `x` (namespace `azure.`): `created`, `env_detail`, `principal_id`, `sku_tier`, `provisioning_state`, `runtime_model_source`.

Ids: the name is the id. When two resources of one subscription share a name (case-insensitive) the web site keeps the plain id and the others take `<name>@<lower-case type>` (a site and its Application Insights component). Children keep their ARM name (`app/slot`, `server/database`). Because the suffix depends on the set, an id can change when a same-name resource first appears.

Tags: a tag named like a secret is dropped; a value that is an email address becomes `[email omitted]`.

## Environment classification

`env` is `prod`, `nonprod` or `unknown`; the finer word (`prod`, `qa`, `dev`, `uat`, `staging`, `sandbox`, `nonprod`) is `x["azure.env_detail"]`. The first rule that decides wins; `env_rule` is `<confidence>:<rule>`:

| Order | Rule | Confidence | Example `env_rule` |
|---|---|---|---|
| 1 | organization rules (`envRules`, patterns on subscription, group, name or one tag) | deterministic | `deterministic:config-group` |
| 2 | tag `env`, `environment`, `stage` or `tier` with a known value | deterministic | `deterministic:tag:env` |
| 3 | a word in the resource group name | inferred | `inferred:resource-group-name:prod` |
| 4 | a word in the resource name | inferred | `inferred:resource-name:qa` |
| 5 | a word in the subscription name | inferred | `inferred:subscription-name:dev` |

Words are whole tokens (`prod`, `prd`, `production`, `qa`, `test`, `dev`, `devtest`, `uat`, `stg`, `staging`, `preprod`, `sandbox`, with up to two trailing digits; camelCase is split). A name that holds two different environment words decides nothing. A deployment slot takes its app's verdict (`deterministic:parent:tag:env`).

## Non-secret facts and what is never read

- Configuration: only the whitelisted keys of `config/web` that are booleans, numbers or short plain words (always on, ftps state, minimum TLS, workers, scm type, runtime version fields, ...) plus `https_only`, as snake_case keys under `config`.
- Runtime: Linux `linuxFxVersion` (`DOTNET-ISOLATED|8.0` gives model `isolated`, `DOTNET|6.0` on a function app `in-process`), Windows `nodeVersion`/`pythonVersion`/`javaVersion`/`phpVersion`/`netFrameworkVersion` (version 5 and later; `v4.0` is every Windows app's default and says nothing). The worker model of a Windows .NET function app comes from the functions' `language` (`DotNetAssembly` is in-process, `dotnet-isolated` is isolated); when that says neither, the model is left out and an `unverified` open item is raised for the app.
- Never requested: app settings, connection strings, auth settings, publishing credentials, keys and secret listings, Key Vault secrets and keys, Application Insights component bodies. `lib/fetch/az.ts` refuses these paths too. The names of app settings cannot be listed with a GET (the only call is a POST that returns values with the names), so `settings` is never filled and each load raises one `limit` open item per app type (function apps, web apps): "app setting names not collectable by read-only GET".
- Key Vault rows are names only (type, location, tags). SQL servers and databases are names, location and sku; no administrator login, no connection string.
- Metrics: `FunctionExecutionCount`, daily, last 30 days, function apps only. Azure Monitor keeps about 31 days, so `executions_90d` is never set; one `limit` open item says so per load.

## Edges

| Edge | Evidence | Confidence |
|---|---|---|
| child `in` parent (slot to app, database to server) | `arm_id` | deterministic |
| app `in` plan | `serverFarmId` | deterministic |
| repo `deployed_as` app, from the deployment source URL | `sourcecontrol` (URL without credentials) | deterministic |
| repo `deployed_as` app, from a tag `repo`, `repository`, `git-repo` or `source-repo` | `tag` | declared |

A repository URL is recognized for Azure DevOps (`dev.azure.com`, `*.visualstudio.com`) and GitHub; the default repo id is `azure-devops/<org>/<project>/<repo>` and `github/<owner>/<repo>`, lower-case, spaces in a project as dashes (`repoIdOf` overrides it). A bare tag value goes through `resolveRepo`; without a known id no edge is written and an `unverified` open item says which tag. Other hosts also give an `unverified` open item. Edges carry a one-entry `confidence_history` whose time is the load time, so a sink should keep an existing history when the confidence is unchanged.

## Reconciliation, errors, open items

- A list read to the end is complete: resources of the unit that are no longer returned are marked gone (`sink.existingIds('resource', 'azure:<sub>/')`), with their `in` edges and any `deployed_as` edge pointing at them. Stale `deployed_as` edges whose resource still exists (a removed tag) are not marked gone, because the sink gives ids only and other sources may write the same edge type.
- A list that fails (403, network, a bad page) is partial: no resource is written, nothing is marked gone. A 403 `AuthorizationFailed` gives an account row with `readable: false`, reason `AuthorizationFailed, needs Reader` and an `access` open item naming the Reader role; any other failure gives a `gap` open item and an error line.
- An app whose own read is refused is still a resource row (from the list) with `access: {readable: false, reason}` and an `access` open item; a 404 leaves it as listed.
- `SourceRun`: `fetched` is the resource row count, `expected` the number of listed entries that could be used, `excluded` lists entries dropped (no id, name or type; a duplicate id). Every draft is checked with `validateRow(kind, row, {draft: true})`; a row that fails is dropped and reported in `errors`.
- Open items are returned in `SourceRun.openItems` (`access`, `limit`, `unverified`, `gap`); the caller merges them with `lib/insight/openitems`.

## Tests

`test/sources-azure-facts.test.ts` (pure parts) and `test/sources-azure-load.test.ts` (loads over the recorded acme fixtures with `test/helpers/azure-arm-fake.ts`, one run through the real `azRunner` rules). No live call is made. Not proven live: the field shapes of the acme fixtures are marked `assumed`; the real shapes were recorded for the resource list, functions, plans and metrics in `test/fixtures/history/recorded/azure/`.
