# Azure source (lib/sources/azure)

Reads one Azure subscription at a time, read-only, and hands drafts of the history kinds `account`, `resource`, `deployment` and `edge` to a sink. It is built on `lib/fetch/az.ts` (`azRunner`: GET only, https only, secret paths refused, bound to one trusted `azure:SUBSCRIPTION`); it never starts a process, never holds a token and never touches storage. Trust, consent and the login model are in `docs/AZURE.md`; the access each call needs comes from `docs/superpowers/specs/2026-12-15-source-capability-probe.md`.

## Settings

```json
{
  "sources": {
    "azure": {
      "subscriptions": ["00000000-0000-0000-0000-000000000000"],
      "env_rules": [{ "match": "group", "pattern": "^rg-live", "env": "prod" }, { "match": "tag", "tag": "tier", "pattern": "^gold$", "env": "prod" }],
      "concurrency": 4
    }
  }
}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `azure.subscriptions` | list of subscription ids (GUIDs) | required | the subscriptions to read. Each must also be trusted on this machine |
| `azure.env_rules` | list of at most 200 rules `{match, pattern, env, tag}` | none | rules that decide the environment before tags and names. `match` is `subscription`, `group`, `name` or `tag` (`tag` names the tag and goes only with it), `pattern` a regular expression matched without case, `env` one of `prod`, `qa`, `dev`, `uat`, `staging`, `sandbox`, `nonprod` |
| `azure.concurrency` | integer, 1 to 16 | 4 | apps read at once |

## Permissions and consent

```text
az login
plangraph setup connect azure --subscription 00000000-0000-0000-0000-000000000000
plangraph ingest source azure
```

The signed-in Azure CLI account needs the Reader role on each subscription; it covers the resource list, the sites, the deployment history, the metrics and the activity log. A subscription that is not trusted is left out and named with its `setup connect` line; when none is trusted the step is refused (docs/AZURE.md).

## Use from code

```ts
import { azureSource } from './lib/sources/azure/index.ts';

const source = azureSource({
  subscriptions: async () => ['<guid>', ...],           // the trusted azure: targets
  client: (subscriptionId) => azRunner(proveTrusted(`azure:${subscriptionId}`), deps),
  envRules: [{ match: 'group', pattern: '^rg-prod', env: 'prod' }],   // optional, decide first
  resolveRepo: (hint) => repoIdForName(hint),           // optional: bare tag value -> repo id or null
  repoIdOf: (ref) => '...',                             // optional: repo id of a repository URL
  concurrency: 4,                                       // optional: apps read at once
  deployments: true,                                    // optional: false skips the deployment history (one request per app and slot)
  swaps: true,                                          // optional: false skips the slot swaps (the activity log of every app that has a slot)
  swapsSince: (key) => marks.get(key),                  // optional: when the swaps of an app were last read (key: azureSwapsMark(resource id))
});
await source.plan(ctx);                 // SourceUnit[] = one per subscription (GUID, lower-case, sorted)
await source.load(unit, sink, ctx);     // AzureRun: a SourceRun with `watermarks` (per app whose activity log was read to its end, the time of the read)
```

`azureResourceId(account, name)` and `azureAccountId(account)` build the row ids (`azure:<subscription guid>/<name>`, `azure:<subscription guid>`).

## What a load does

Per subscription (the load unit):

1. `GET /subscriptions/{id}` for the display name, state and tenant (optional; the account is recorded under its id if it fails).
2. `GET /subscriptions/{id}/resources?$expand=createdTime,changedTime,provisioningState`, all pages (`nextLink`). Only the whitelisted top-level fields of each entry are read; `properties` of a generic resource are never copied.
3. For each web site (not slots): the site, `config/web`, `sourcecontrols/web`; for function apps also `functions` and Monitor `FunctionExecutionCount` for the last 30 days. Slots, plans, databases, vaults and the rest come from the list alone.
4. For each web site and each deployment slot: `GET .../sites/{name}/deployments` and `GET .../sites/{name}/slots/{slot}/deployments` (api-version 2023-12-01, `nextLink`, at most 20 pages), the deployment history the service keeps for the app.
5. For each web site that has a deployment slot, one after the other: `GET /subscriptions/{id}/providers/Microsoft.Insights/eventtypes/management/values` (api-version 2015-04-01) with `$filter=eventTimestamp ge '<since>' and resourceUri eq '<the app's id>'` and a `$select`, all pages (at most 400), for the slot swaps of the app ("Slot swaps" below).
6. Writes the account, the resources, the deployment records, the swaps and the edges, then reconciles gone rows (a deployment record and a swap are never marked gone).

## Rows

| Kind | Id | Content |
|---|---|---|
| `account` | `azure:<sub>` | provider, name (display name, else the id), `account_kind: subscription`, `readable`, `reason`, `last_attempt`; state under `x["azure.state"]`; tenant in `src.tenant` |
| `resource` | `azure:<sub>/<name>` | type (usual casing), kind, location, sku name, tags, resource group, state (site state, else provisioning state), `last_modified`, `env`, `env_rule`, `identity` (type only), `access` |
| `resource`, apps | same | `runtime`, `hostnames`, `service_plan`, `deploy_slots`, `config`, `functions`, `metrics` |
| `deployment` | `<resource id>@<native deployment id>` | `resource` (the app or the slot), `at`, `finished`, `tool`, `author`, `state`, `active`, `commit`, `branch`, `build`, `message`; the service's status number under `x["azure.status"]` |
| `deployment`, a slot swap | `<resource id>@swap-<correlation id>` | `resource` (the slot the swap went into; the app itself for production), `at`, `finished`, `tool` (`SlotSwap`), `author` (a user), `state` (`Succeeded`), `message`; the slot the content came from under `x["azure.swap_source"]`, a caller that is not a user under `x["azure.caller_id"]` |
| `edge` | `<type>\|<from>\|<to>` | `in` (child to parent, app to plan), `deployed_as` (repo to app) |

Extensions under `x` (namespace `azure.`): `created`, `env_detail`, `principal_id`, `sku_tier`, `provisioning_state`, `runtime_model_source`.

Ids: the name is the id. When two resources of one subscription share a name (case-insensitive) the web site keeps the plain id and the others take `<name>@<lower-case type>` (a site and its Application Insights component). Children keep their ARM name (`app/slot`, `server/database`). Two of the same name and type (in two resource groups) are `<name>@<type>@<group>`, and a still repeated id gets `~` and 8 hex characters of a hash of the full ARM id. Because the suffix depends on the set, an id can change when a same-name resource first appears.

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

## Deployment history

One `deployment` row per record of `Microsoft.Web/sites/deployments`, for apps and for slots. What a record gives, measured on 40 apps and slots of real subscriptions (303 records, read on 2026-12-27 with the reader's own sign-in, no request refused):

| Field of the row | From | What was seen |
|---|---|---|
| `at`, `finished` | `start_time` (else `received_time`, else `end_time`), `end_time` | every record had all three |
| `tool` | `deployer` | `OneDeploy`, `VSTS`, `VSTS_FUNCTIONS_V1`, `VSTS_FUNCTIONS_V2`, `VSTS_ZIP_DEPLOY_FUNCTIONS_V2`, `ZipDeploy`, `az_cli_functions` |
| `author` | `author`, `author_email` through `ctx.person` | `N/A` on 279 of the 303 records (then the field is absent); a name on 24 `VSTS` records; never an email |
| `state` | `provisioningState` | `Succeeded`, or missing on a few records |
| `commit`, `branch`, `build` | `message`, when it is the JSON a pipeline task writes: `commitId`, `branch`, `buildId`, `buildNumber`, `releaseId`, `collectionUrl` (the organization), `teamProjectName` | JSON on every `VSTS`, `VSTS_FUNCTIONS_V1` and `VSTS_FUNCTIONS_V2` record; `releaseId` only on a classic release |
| `message` | `message`, when it is plain text, cleaned and cut to 300 characters | `OneDeploy`, `Created via a push deployment` |

- Only those fields are read: the record's `url`, `log_url` and `site_name` are never copied, and the app's own deployment engine (its `scm` host) is never contacted. Publishing credentials and publish profiles stay refused (`lib/fetch/az.ts`).
- The message is free text that ends up in committed files, so before the cut it loses the user info, query and fragment of every URL, e-mail addresses (`[email omitted]`), the value of a named secret (`password=`, `password =>`, `token:`, `--api-key`, a bearer credential; the value of a pair such as `"name":"DB_PASSWORD","value":"..."` or `<add key="ApiKey" value="..."/>`; the text of an element such as `<password>`) and token-like text (`[redacted]`: 20 or more characters in which letters and digits alternate, so GUIDs and full commit hashes too). Text that starts with `{` or is a JSON list, and is not the JSON of a pipeline task, is dropped (`[ACME-1] fix` is kept). This is a filter on shape: a secret that looks like an ordinary word is not recognized (`lib/sources/azure/message.ts`).
- The service keeps a short list: no app answered more than 11 records and none had a `nextLink`. That is why a record is never marked gone: a deployment that has left the list is known only if a load ran while it was on it. At most one record per app is `active`: when a list was read, a stored record that is not on it gets `active: false`, and of two that say so the newest keeps the flag. A record listed twice is stored once.
- Who deployed is known only when the record names an author. The activity log does not say more for a zip, OneDeploy or pipeline deployment: it holds configuration writes and publish-profile reads and no event of such a deployment. It does hold every slot swap, which this list does not show: swaps are read from it ("Slot swaps" below).
- Whether a deployment was made by a pipeline or by hand is not stored: `plangraph trace <app>` works it out from the `pipeline_run` rows of the Azure DevOps source (`docs/QUERY.md`, "Deployments of an app").
- A history that cannot be read does not fail the load: a 403 gives an `access` open item of the app (`deployment history of <app> is not readable: AuthorizationFailed, needs Reader`), any other failure a `gap` open item (`deployment history of <app> could not be read (<code>)`); a list in which no record has a usable id and time a `gap` too (`deployment history of <app> could not be used: ...`); a 404 (the app vanished after it was listed) gives none. When the app itself could not be read its history is not asked, and the open item is the one of the app (`app <app> could not be read: ...`). `trace` of the app prints the open item in each case.
- Cost: one more request per app and slot (a caller of `azureSource` can turn it off with `deployments: false`; there is no `config.json` key for it, nor for `swaps`).

## Slot swaps

A slot swap puts the content of one slot into another (usually into production) and adds no record to the deployment history of either. The activity log holds it, so each finished swap becomes one `deployment` row of the slot it swapped into, with the tool `SlotSwap`.

What the log gives, measured on two real subscriptions on 2026-12-28 with the reader's own sign-in (GET only; 41 apps that have a slot, 594 finished swaps in 90 days):

- One swap is nine events (read in full for six swaps; the counts of all 594 agree). Seven share one correlation id: the request `Microsoft.Web/sites/slots/slotsswap/action` (`Started`, `Accepted`, and `Succeeded` or `Failed` at the end), whose `caller` is who asked and whose `resourceId` is the slot the content comes from, and between them what the service did (`StartSlotWarmup`, `ApplySlotConfig`, `EndSlotWarmup`, `SlotsSwap`), each `Succeeded`, with a message. The service logs the swap a second time on the app under another correlation id (`SwapWebSite`, `Started` and `Succeeded`, no caller). Only the first group is read, so a swap is counted once.
- The target slot is in no field. It is in the message of the service's events: `Initial state for slot swap operation is (Source slot: '<slot>', ...) (TargetSlot: '<slot>', ...)`. A swap whose events name no slot of the resource list is not guessed: it is counted in one `unverified` open item of the app, and the watermark of the app is held at the oldest such swap, so every later load reads the log from one day before it and the item stays, until the swap can be placed (its slot is listed again) or is 90 days old.
- The caller of every one of the 594 swaps was an object id, not a user name (the claims of the events read in full are those of an application). It is kept under `x["azure.caller_id"]` and is never a person. A caller that is a user name (the documented form for a person; none was in the sample) goes through `ctx.person` and becomes `author`.
- `at` is the time of the first succeeded `slotsswap/action` event (the service finished swapping), `finished` the time the request ended. A swap that failed or has not finished gives no row.

How it is asked, and what it costs:

- The filter of the activity log takes a start time and one of a resource group, a resource, a resource provider or a correlation id; it cannot name an operation (`operationName` answered 400). Reading every `Microsoft.Web` event of a subscription was tried on both: for subscription A (the one with the 594 swaps) it was stopped after 27 minutes, most of its events being autoscale events of its plans; for subscription B it took 488 requests and 532 seconds (85,409 events, no swap). So the log is asked per app that has a slot (`resourceUri eq` returns the events of the app and of everything under it, its slots included): the 19 such apps of A took 132 requests and 118 seconds (23,473 events), the 22 of B 445 requests and 485 seconds (79,270 events). For B that is as much as reading the whole provider, because most of its events are pipelines reading the settings of slots. A later run asks one request per app (A: 19 requests, 10 seconds).
- A page holds at most 200 events; 400 pages per app are read at most (the busiest app needed 217). The service allows 50 requests in 30 seconds, so the apps are read one after the other. Of a next link only the skip token is used: the next request is this module's own address again.
- The log keeps 90 days and refuses an older start (400), so a first read starts 90 days less one hour back. An app read to its end answers the time of the read in `AzureRun.watermarks`; with `swapsSince` the next read of that app starts one day before it (an event can reach the log late), which is one request per app. An app with a swap that could not be placed answers the time of that swap in place of the time of the read (which is then under the same key with `-read`). When the last read of an app is older than the log keeps, a `limit` open item of the app names the days that were not read; the next load closes it. A load that starts from a mark did not see the callers of older swaps, so it answers `complete: false`: that matters only to a run without the identity cache, which then marks nobody gone (`docs/sources/INGEST.md`). `ingest source azure` keeps the marks in the cache with the other watermarks; `--full` ignores them. The resource list itself is read whole every time.
- Only `eventTimestamp`, `operationName`, `caller`, `resourceId`, `status`, `correlationId` and the message of an event are read, and only of the events of a swap. The service sends the claims of the caller with every event; they are never read.
- A log that cannot be read does not fail the load. A 403 is one `access` open item of the subscription (`slot swaps of subscription <name> are not readable: AuthorizationFailed on the activity log, needs Reader`) and no other app is asked: the permission (`Microsoft.Insights/eventtypes/values/read`, which Reader holds) is one of the subscription. Any other failure is a `gap` open item of that app (`slot swaps of <app> could not be read (<code>)`), and that app keeps its old watermark; an answer without a list of events is such a failure. What was open about the swaps of an app whose log was not read (a swap that could not be placed, days that were lost) stays open until its log is read again. The subject of every open item about swaps is the id of the app or of the account with `:swaps` after it, so it never replaces another item of the same class. A subscription whose resource list is refused has no apps to ask: its one `access` open item says that nothing of it was read. `trace` of an app prints these open items.
- Not read: a swap of an app that has no slot left in the resource list, and a swap older than 90 days at the first load.

## Function list

When the function list of a function app answers 400 or times out (its host is down or misconfigured), the load goes on: the app row has no `functions` and an `unverified` open item says so.

## Edges

| Edge | Evidence | Confidence |
|---|---|---|
| child `in` parent (slot to app, database to server) | `arm_id` | deterministic |
| app `in` plan | `serverFarmId` | deterministic |
| repo `deployed_as` app, from the deployment source URL | `sourcecontrol` (URL without credentials) | deterministic |
| repo `deployed_as` app, from a tag `repo`, `repository`, `git-repo` or `source-repo` | `tag` | declared |

A repository URL is recognized for Azure DevOps (`dev.azure.com`, `*.visualstudio.com`) and GitHub; the default repo id is `azure-devops/<org>/<project>/<repo>` and `github/<owner>/<repo>`, lower-case, spaces kept, as the git and ado sources write it (`repoIdOf` overrides it). A load marks gone a `deployed_as` edge that was written with dashes for the spaces, once it writes the edge under this id. A bare tag value goes through `resolveRepo`; without a known id no edge is written and an `unverified` open item says which tag. Other hosts also give an `unverified` open item. Edges carry a one-entry `confidence_history` whose time is the load time, so a sink should keep an existing history when the confidence is unchanged.

## Reconciliation, errors, open items

- A list read to the end is complete: resources of the unit that are no longer returned are marked gone (`sink.existingIds('resource', 'azure:<sub>/')`), with their `in` edges and any `deployed_as` edge pointing at them. Stale `deployed_as` edges whose resource still exists (a removed tag) are not marked gone, because the sink gives ids only and other sources may write the same edge type.
- A list that fails (403, network, a bad page) is partial: no resource is written, nothing is marked gone. A 403 `AuthorizationFailed` gives an account row with `readable: false`, reason `AuthorizationFailed, needs Reader` and an `access` open item naming the Reader role; any other failure gives a `gap` open item and an error line.
- An app whose own read is refused is still a resource row (from the list) with `access: {readable: false, reason}` and an `access` open item; a 404 leaves it as listed.
- `SourceRun`: `fetched` is the resource row count, `expected` the number of listed entries that could be used, `excluded` lists entries dropped (no id, name or type; a duplicate id). Every draft is checked with `validateRow(kind, row, {draft: true})`; a row that fails is dropped and reported in `errors`.
- Open items are returned in `SourceRun.openItems` (`access`, `limit`, `unverified`, `gap`); the caller merges them with `lib/insight/openitems`.

## Errors and what to do

| What you see | What to do |
|---|---|
| refused, `no subscription of sources.azure is trusted on this machine` | run the `plangraph setup connect azure` line printed with it |
| `access` open item, `AuthorizationFailed, needs Reader` | give the signed-in account Reader on the subscription, or take it out of `azure.subscriptions` |
| `gap` open item and an error `resource list: ...` | the list could not be read to its end; nothing changed, run the load again |
| `the Azure CLI` is missing or signed out | install it or run `az login` |
| `dropped <kind> <id>: ...` in `errors` | that row failed validation and was left out; report it with the message |

## Tests

`test/sources-azure-facts.test.ts` (pure parts), `test/sources-azure-deployments.test.ts` (the deployment history: the mapper, the loads, the open items; the fixtures under `test/fixtures/azure-deployments/` carry the field names the service returned, with invented values), `test/sources-azure-swaps.test.ts` (the slot swaps: the mapper, the requests, the watermarks, the open items; `test/helpers/azure-swap-events.ts` builds the events in the shape the service returned) and `test/sources-azure-load.test.ts` (loads over the recorded acme fixtures with `test/helpers/azure-arm-fake.ts`, one run through the real `azRunner` rules). No live call is made. Not proven live: the field shapes of the acme fixtures are marked `assumed`; the real shapes were recorded for the resource list, functions, plans and metrics in `test/fixtures/history/recorded/azure/`.
