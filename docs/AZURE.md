# Azure DevOps, Azure and Entra (lib/fetch/az.ts)

Read-only readers for three Microsoft sources, built on the Azure CLI sign-in you already have. This page says how the login works, which hosts are contacted, what is read, what is never read and which access each endpoint needs. The access column comes from the probe of 2026-12-15 (`docs/superpowers/specs/2026-12-15-source-capability-probe.md`); it is what one owner's login could read, not a promise for yours.

This page covers the trust, consent and network layer (`lib/fetch/az.ts`, `setup trust`, `setup connect`). The readers that turn the answers into history rows are docs/sources/ADO.md, AZURE-SOURCE.md and ENTRA.md; `plangraph ingest source` (docs/sources/INGEST.md) runs them with the clients of this page.

## The login model

plangraph keeps no credential for these sources: no registry entry, no environment variable name, no file. The access token comes from your own Azure CLI:

```text
az account get-access-token [--tenant GUID] --resource RESOURCE --query accessToken -o tsv
```

- The command runs through an injected process runner with `shell: false` and an environment built by allowlist (`lib/childenv.ts`: the base names, plus `AZURE_CONFIG_DIR` outside Claude Code). No other variable reaches it.
- Inside Claude Code a proxy or certificate variable stops the request before `az` starts, as for `gh`.
- The token is held in memory (15 minutes, then asked for again; once more after a 401). It is registered for redaction, so it is replaced by `[redacted]` in any message plangraph builds. It is never written to a file, printed, logged, put in an error or accepted as an argument.
- The Resource is one of three fixed values: `499b84ac-1321-427f-aa17-267ca6975798` (Azure DevOps), `https://management.azure.com/` (Azure Resource Manager) and `https://graph.microsoft.com/` (Microsoft Graph). Nothing else is asked for.
- `--tenant` is a GUID or absent (the CLI's default directory). For an `entra:` target it is the trusted tenant.

If `az` is missing or you are signed out, the error says so and names `az login`.

## Targets and consent

```text
plangraph setup connect ado --org ORG
plangraph setup connect azure --subscription GUID
plangraph setup connect entra --tenant GUID
```

Each does one thing: it records the target in your own trust list (`ado:ORG`, `azure:SUBSCRIPTION`, `entra:TENANT`), outside the work tree, with one consent, all or nothing, exactly as `connect github` and `connect confluence`. The consent token binds the action `connect <target>` and the folder, lives 30 seconds and works once. These forms take no credential option: `--email-env` and `--token-env` are refused with a message. `setup trust ado:ORG` (and the other two) records the same thing.

Shapes: an organization is letters, digits and hyphens, 1 to 50 characters; a subscription or tenant is a GUID, stored lower-case. Anything else is refused and not echoed.

A source is read only for a trusted target. The client is built from a proof that the target is trusted (`azRunner`); without one no token is asked for and no request is made. The proof also binds the scope: an Azure DevOps request must be under `/ORG/`, an ARM request under `/subscriptions/SUBSCRIPTION`, a Graph request uses a token for `TENANT`.

## The network rules

- GET only. Any other method is refused (`read_only`) before a token is asked for.
- https only; the host exactly `dev.azure.com`, `management.azure.com` or `graph.microsoft.com`; no user name, no port, no fragment; a path and query of plain characters, no `://`, no `..`, no encoded dot or slash in the path.
- Redirects are never followed: any 3xx is an error and the token is never forwarded.
- 429: `Retry-After` is a minimum, then jittered backoff (1, 2, 4, 8 s), at most 4 retries; a `Retry-After` above 120 s stops the run.
- 30 s timeout per request; the body is read in chunks and abandoned at 64 MiB.
- Only `Accept`, `If-None-Match` and, for Microsoft Graph, `ConsistencyLevel: eventual` (what a `$count` needs; any other value or host is refused before a token is asked for) can be chosen; the `Authorization` header is built inside the client.
- Paging (`azPages`): Azure DevOps `$top` and `$skip`, or `continuationToken` (header `x-ms-continuationtoken` or body); ARM `nextLink`; Graph `@odata.nextLink`. A next link must be https, on the host of the first request and not the page just read, so an answer never chooses where the token goes.

## What is read, and the access it needs

| Source and endpoint | Access needed (from the probe) | Note |
|---|---|---|
| Azure DevOps (api-version 7.1): projects, git repositories, pull requests (`$top`/`$skip` 1000), threads, commits, iterations, refs, branch stats, build definitions, builds (`x-ms-continuationtoken`), pipelines, policy configurations, work items and work item types, iterations | read access to the organization's projects and repositories | A disabled repository answers 404. Work item queries (WIQL) are POST and are not read. |
| ARM: subscription resource list, function app functions, site configuration, deployment slots, the deployment history of an app and of a slot (`Microsoft.Web/sites/deployments`), app service plans, SQL servers and databases (names), Monitor metrics definitions and metrics, the activity log events of an app that has deployment slots (`Microsoft.Insights/eventtypes/management/values`, read for slot swaps; 50 requests in 30 seconds at most) | Reader on the subscription (`Microsoft.Resources/subscriptions/resources/read`) | Two of the four probed subscriptions answered 403 `AuthorizationFailed`: they need Reader. Monitor metrics are clamped to about 31 days. |
| Graph v1.0 and beta: organization, domains, applications and service principals (with `$select`, see below), authentication event flows, conditional access policies and named locations, custom authentication extensions, user count | the default directory read permissions of a member | Authentication methods policy and strengths need `Policy.Read.All`; identity providers need `IdentityProvider.Read.All`: both answered 403. B2C user flows do not exist in External ID tenants. |

## What is never read

The client refuses these paths and fields even for a trusted target (`secret_path`), whatever the access of your login:

- App setting values and connection strings: `.../config/appsettings`, `.../config/connectionstrings`, `.../config/authsettings`, `.../config/publishingcredentials`. Their listing is a POST that returns values with the names, and this client sends no POST, so **app setting names cannot be read at all**: the names-only projection the plan wanted is not reachable with GET (unverified alternatives are not used).
- Any key or secret listing: `listKeys`, `listSecrets`, `listConnectionStrings`, `listCredentials`, `listSasToken`, `publishxml`, `functions/admin/token`.
- Key Vault secrets and keys (`.../vaults/V/secrets`, `.../vaults/V/keys`). The vault data plane (`vault.azure.net`) is not on the host list.
- Application Insights components and their keys: a component carries its instrumentation key and connection string, so neither its list nor a single component is read (the generic resource list does not carry them and is allowed).
- Azure DevOps service connections, variable groups, secure files and tokens.
- Microsoft Graph client secrets and certificates: a request for `applications` or `servicePrincipals` must carry a `$select` that names neither `passwordCredentials`, `keyCredentials` nor any secret field; `passwordCredentials`, `keyCredentials`, `addPassword`, `addKey`, a user's `authentication` methods and BitLocker keys are refused.

## Testing and what is unproven

The tests use a fake process runner and a fake `fetch` (`test/az-token.test.ts`, `test/az-client.test.ts`, `test/trust-az.test.ts`); no live call is made. Not proven: that your login can read each endpoint (see the access column), that the real `az` and the real services answer as the fixtures do, and the real `az` on Windows (`az` is a `.cmd` there: `lib/fetch/az-exec.ts` starts it as `cmd.exe /d /s /c` over the absolute path of `az.cmd`, only when every argument matches `[A-Za-z0-9._:/=,@+-]` and the path has no character cmd.exe reads; `test/az-exec.test.ts` pins the rules with a fake process runner, so the exact command line is unproven against a real `az.cmd`). The `az` process itself contacts Microsoft's sign-in service when it refreshes a token; that host is not in `plugin.json`'s `network.hosts` and has not been checked against the sandbox allowlist.
