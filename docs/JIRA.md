# Jira reader (lib/jira.ts)

Read-only, and the only Jira module that touches the network (the Azure DevOps, Azure and Entra reader is a separate client, `lib/fetch/az.ts`: `docs/AZURE.md`). Never put a token in a file, a CLI argument or a log.

## Modes (`jira.auth.mode` in config)

| mode | token | URL | use |
|---|---|---|---|
| `scoped` (default) | Cloud API token with scopes | `https://api.atlassian.com/ex/jira/{cloudId}` (built for you) | recommended |
| `site-token` | unscoped Cloud token | `https://<site>.atlassian.net` | fallback, Atlassian is deprecating unscoped tokens |
| `datacenter` | Personal Access Token (Bearer) | your Jira host | Data Center / Server |

Config (committed, treated as untrusted): `{"jira":{"auth":{"mode":"scoped"},"cloud_id":"<uuid>","jql":"project = ABC"}}`. For `site-token` also `base_url`. In scoped mode `base_url` stays unset (an empty string, as `plangraph setup init` writes it, counts as unset). A missing tenant (no `cloud_id` in scoped mode, no usable `base_url` otherwise) is refused before any credential helper runs, with a message that names the missing field. The site a committed config names gets no credential until you trust it yourself: `plangraph setup connect jira ...` does that, or `plangraph setup trust jira:<cloud id or host>` (a host on a port other than 443 as `jira:host:port`). Until then `ingest jira pull` and `ingest jira text` exit 3, read no credential and name the command. A Data Center host is NEVER read from the repo: set `PLANGRAPH_JIRA_DC_HOSTS=jira.corp.example` (comma list, `host:port` allowed) in your shell or user config. Optional pin for site tokens: `PLANGRAPH_JIRA_SITES=acme.atlassian.net` so a committed config cannot aim your token at someone else's tenant. Inside Claude Code `PLANGRAPH_JIRA_DC_HOSTS` and `JIRA_BASE_URL` are ignored and `PLANGRAPH_JIRA_SITES` only narrows (it gives no site the generic credentials): the Data Center host allowed there is the one your own registry decided for this repository (an approved alias). See SECURITY.md, Trust boundaries.

## Setup recipe (scoped token)

1. Create the token: Atlassian account settings, Security, API tokens, "Create API token with scopes" (wording unverified, check the UI). Pick Jira as the app and grant read scopes only: `read:jira-work`, `read:jira-user`, and for sprint data `read:sprint:jira-software`, `read:board-scope:jira-software`, `read:issue:jira-software`, and `read:project:jira` (the board list needs it: without it no board and no sprint is read). Granular equivalents exist. Set a short expiry.
2. Find the cloudId (not a secret): open `https://<site>.atlassian.net/_edge/tenant_info` in a browser, copy `cloudId`. Put it in config as `cloud_id`.
3. Provide credentials, first match wins:
   - `export JIRA_EMAIL=you@corp.example JIRA_API_TOKEN=...` (type it in your own shell, do not paste into files)
   - `export JIRA_OP_REF=op://Vault/Jira/token` (1Password CLI; the secret may also be `email:token`)
   - Windows: `cmdkey /generic:plangraph-jira /user:you@corp.example /pass` (prompts for the token; an email as the user name is used as the account); macOS: `security add-generic-password -s plangraph-jira -a "$JIRA_EMAIL" -w` (prompts for the token); Linux: `secret-tool store --label plangraph-jira service plangraph-jira`. With a keychain secret, still export `JIRA_EMAIL` or store the secret as `email:token`.
4. Trust the site once (`plangraph setup connect jira --host H --jql QUERY --alias NAME` (or `--jql-file FILE` for a query with quotes), or `plangraph setup trust jira:<cloud id or host>`). Smoke test: `plangraph ingest jira pull --out /tmp/snap.jsonl` prints one line like `pulled 12 issues (full), drift 0, complete, hash a1b2c3`. A 401 means wrong mode for the token type (the error says so); an "anonymous identity" error means the token was not accepted.
5. Rotation: create the new token, replace it in env/1Password/keychain, run the smoke test, then revoke the old token in Atlassian. Nothing in the repo changes.

## Writing to the tracker (`plangraph record tracker sync`)

The read client (`lib/jira/client.ts`) never writes. A separate writer (`lib/jira/write.ts`) has its own allowlist: create an issue, update an issue, transition an issue, delete an issue, and the two reads they need (an issue's transition list and the create metadata). Writing is off until the owner turns it on, and the gates are code, not prompts:

- The site must be trusted (`plangraph setup trust`), as for every read.
- The write credential is a separate variable: `PLANGRAPH_TRACKER_WRITE_TOKEN` (and `PLANGRAPH_TRACKER_WRITE_EMAIL` for a Cloud site). The read token is never used to write and the write token is never used to read. With no write token every write is refused. Give it a tracker account without the delete permission unless you mean to allow deletes: that is the last backstop.
- `config.json` `tracker.authorize` lists what may be written: `{"operations": ["create", "update", "transition"], "projects": ["ACME"], "max_changes": 20}`. An absent or empty block refuses every write, whatever flags are passed. An operation, a project or a count outside it is refused.

Other `tracker` keys: `project` (the project creates go to), `push` (which fields a diff pushes: `sprint`, `assignee`, `points`, `parent`; default all four; status is never pushed by a diff), `issue_type` (default Task), `epic_type` (default Epic), `close_to` (default Done), `reopen_to` (default To Do), `fields` (`sprint` and `points` custom field ids; they default to `fetch.jira.sprint_field` and `fetch.jira.story_points_field`).

- `plangraph record tracker sync --preview` prints the change set and a preview id and sends nothing. It creates an issue for each plan task with no link (the epic first), updates a linked task whose pushed fields differ from the fetched tracker issue, moves a Done issue back when a reopening stands, and moves or deletes only the keys you name (`--close KEY...`, `--set-status KEY... --to NAME`, `--delete KEY... --allow-delete`) or the extra issues `check --links` lists (`--close-violators`, `--delete-violators`). Closing an extra issue counts its story points as delivered a second time, because the kept issue carries the task's points: add `--zero-extra-points` to set the points of each open extra to 0 first (the old value stays in the revert log). It refuses while `check --links` shows an unresolved match a create could duplicate.
- Assignee ids come from `plangraph record tracker sync --map-users`: a read-only user search into `cache/tracker-users.json` (git-ignored). Only an exact display name that matches one active user is mapped; any other name is refused, never guessed. A plan sprint no fetched issue belongs to is left out of the change and named in the preview.
- `plangraph record tracker sync --apply --preview-id ID [--limit N]` recomputes the change set and refuses when it differs from the one the preview showed. `--limit 1` is the first-issue check. Changes go in batches of ten and stop at the first error; 429 and 5xx are retried with backoff. Every create carries the labels `plangraph-created` and `plangraph-id-<hash>`, and a search by that label runs before the create, so a rerun after a lost response links the issue it finds and creates nothing. An update re-reads the issue first and is skipped, and reported, if the tracker changed it after the preview. The log `cache/tracker-writes/DATE-ID.jsonl` holds keys and previous values; `--revert LOG` restores updates and transitions. A create is not undone (close it in the tracker) and a delete cannot be reverted.

## Behaviour

- Safety: https only, no userinfo or non-default port, hostname must be exactly `api.atlassian.com` or one label + `.atlassian.net` (Data Center: user allowlist). Redirects are never followed (Authorization is never forwarded). Every request must match a read-only (method, path) allowlist before the network is touched. Issue keys must match `^[A-Z][A-Z0-9]*-\d+$`. `GET /myself` runs first and fails loudly on 401 or an anonymous/inactive identity.
- Search: `POST /rest/api/3/search/jql` with explicit fields, `nextPageToken` paging until `isLast`; empty or ORDER BY-only JQL is refused locally; the JQL's own ORDER BY is replaced by `ORDER BY key ASC` (stable while paging). Counts: `POST /search/approximate-count`, advisory only (warn on drift above max(5, 2%), never fail).
- Delta: `updated >= "yyyy-MM-dd HH:mm"` formatted in the token user's time zone (from `/myself`), starting at the newest `updated` in the previous snapshot minus a 5 minute overlap; rows are merged by key and a staler copy never wins. If the zone is unknown the pull is full. Delta cannot see deleted, moved or no-longer-matching issues: use `--full`, `fullReconcileEvery`, or watch for `WARN count_drift`.
- Rate limits: 429 honors Retry-After as a minimum, backoff 1s,2s,4s,8s x (0.7..1.3), max 4 retries; a `quota` RateLimit-Reason, or a Retry-After above 120s, stops with the reset time instead of sleeping.
- Failure: a mid-pagination error returns `ok:false, snapshot:null` and the CLI exits non-zero without writing. Auth, config and unbounded-JQL errors throw before any data is fetched.
- Snapshot JSONL: line 1 `{schema:1, meta}`, then one issue per line sorted by key. `meta.content_hash` covers issues only, so unchanged Jira content gives an identical hash.

## Atlassian connector payload and import (`plangraph ingest jira import`)

Shape of the connector's issue result: **verified on one real payload, 2026-11-22** (structure only; other variants are unverified). `issues.nodes[]` objects have keys `expand`, `fields`, `id`, `key`, `webUrl`. Custom fields are NOT `customfield_NNNNN` keys under `fields`: they are nested under `fields.customFields`, keyed by DISPLAY NAME, each entry `{ id: 'customfield_NNNNN', value }`:

- `customFields['Sprint'] = { id, value: [ { id, name, state, boardId, goal, startDate, endDate } ] }`
- `customFields['Story Points'] = { id, value: <number> }`, `customFields['Epic Link'] = { id, value: '<KEY>' }` (not stored in the snapshot).
- `issuelinks[]` carry `type {name, inward, outward}` and `inwardIssue`/`outwardIssue` with the far issue's `key` and `fields {summary, status, priority, issuetype}`. The compact view omits `issuelinks`, so an issue without the field keeps the links already known.

Sprint lookup order in `normalizeIssue(raw, { sprintField })`: (1) the `customFields` entry whose `id` equals `sprintField`; (2) the entry named exactly `Sprint` (case-sensitive, also used when `sprintField` is not configured); (3) REST-style `fields[sprintField]`. Only own properties are read; `__proto__`, `constructor` and `prototype` names are skipped; a `customFields` that is not an object, or entries that are not objects, are ignored. The value goes through the same parser as REST (array of sprint objects, or the `...Sprint@1[id=..]` string form), so the same data gives the same normalized `sprint`. Sprints are reduced to `{id, name, state}`; names are one sanitized line capped at 80 characters, states 20. At most 20 sprints are kept per issue: the 20 with the highest ids (ids grow over time, so these are the newest and include the current sprint; Jira lists sprints oldest first), sorted by id; older ones are dropped without a warning, whatever the input order.

Dropped on purpose (never stored): assignee `emailAddress`, `avatarUrls` and `accountId` (only `displayName` is kept), link far-side `summary`/`status`/`priority`/`issuetype`, sprint `goal`, `boardId`, dates, Story Points and Epic Link. `status`, link `type` and `rel` are sanitized one-line strings capped at 80 characters.

### Slim connector call: measured shape and limits

Measured on one real site (counts and sizes only). A default connector call for one ticket with 22 links returned about 15,000 characters, mostly link far-side data that `ingest jira import` drops. A request limited to the fields below is about 1.9 KB per issue.

Request `fields` as `summary`, `status`, `assignee`, `updated`, `resolutiondate`, `issuelinks`, plus the site's Sprint and Story Points ids. Find those ids once: fetch one issue with `view: evidence` and read `fields.customFields`, which is keyed by display name, each entry `{ id, value }`. The ids differ per site.

Three steps keep `check --drift` from going blind on a connector fetch. Put the Sprint custom field id in the request `fields`: without it the cache holds no sprint and `check --drift` prints `sprint drift not checked: the fetched issues carry no sprint field; request the sprint field`. `plangraph ingest saved --sys jira FILE --tenant ALIAS` takes the raw connector file directly (`ingest jira import` is optional). Map assignees with `plangraph status --identities --propose`: until a person is mapped, `check --drift` prints `N assignees are unmapped: run plangraph status --identities --propose`. Both hints, the coverage lines and every `TRACKER_ONLY` line print before the findings, so the output bound cuts only findings, and the `... M more` tail is the last line.

Which Story Points value wins: a configured Story Points id is authoritative. If the issue carries that id (a `customFields` entry with that `id`, else a top-level `fields[id]`), its value is used, and a value that is not a finite number is dropped; the entry named `Story Points` is never consulted then. If the issue does not carry the id, or no id is configured, the entry named exactly `Story Points` is read.

```
searchJiraIssuesUsingJql({
  cloudId: "<cloud id>",
  jql: "project = T order by updated desc",
  fields: ["summary", "status", "assignee", "updated", "resolutiondate", "issuelinks", "<Story Points customfield id>", "<Sprint customfield id>"],
  maxResults: 100
})
```

Limits and procedure:

- One page holds at most 100 issues; follow the cursor (`pageInfo`) for the next page. A page with `hasNextPage: true` imported alone makes the snapshot `partial`, never `complete`.
- Delta: add `updated >= "<last>"` to the JQL, with `<last>` the newest `updated` already in the snapshot.
- The connector has no issue export tool.
- Syncs above about 100 issues use `plangraph ingest fetch` (terminal, owner's own credentials) instead of paging through the connector.
- Save each page's result to a file and run `plangraph ingest jira import FILE --out snapshot.jsonl`.

`plangraph ingest jira import` accepts that slim shape (tested on the synthetic fixture built from the verified payload shape above): link `type`
trimmed to `name` only gives an empty `rel`; a field the response leaves out (`summary`, `status`, `assignee`, `updated`,
`resolutiondate`, the Sprint entry, `issuelinks`) keeps the value already in the snapshot, while a field that is present, even `null` or
an empty list, replaces it. With no previous snapshot nothing is invented (empty strings, no sprint).

Bulk rule: for more than about 20 tickets use `plangraph ingest jira pull` (token, no model tokens spent). Otherwise a subagent pages `searchJiraIssuesUsingJql` into files and runs `plangraph ingest jira import` on them, returning one line (the import summary), so ticket content never enters the main context.

### One loader, two doors for a saved result

A saved connector result goes in through one of two commands, and both use the mapping of the token path they stand beside:

| command | writes | same mapping as | what it needs from each issue |
|---|---|---|---|
| `plangraph ingest source jira --saved FILE...` | the history tier: work items, details (comments, change history), sprints, links, people | `plangraph ingest source jira` (`lib/sources/jira`) | a summary, a status, a created and an updated time; ask the connector for every field and the changelog |
| `plangraph ingest saved --sys jira FILE --tenant ALIAS` | the git-ignored cache (`cache/jira.jsonl`) | `plangraph ingest fetch` (`lib/graph/provider.ts`) | a key; the slim field list above is enough |

Neither blanks a known value. A field an issue does not carry (not an own property of `fields`) keeps the stored value; a field that is present, even `null` or an empty list, replaces it. Neither replaces a newer copy (`updated`) with an older one; in the cache the older copy only fills what the row does not know. The copies of an issue that is in the input more than once, in one file or in several, are applied oldest first. With no stored value nothing is invented: the field stays empty and is counted in a gap. Both print what the file could not say as `gap CODE` lines and put the list in the `--json` data as `gaps` (`{code, count, text}`). The codes of `ingest saved`: `older` (the cached row is newer than the copy in the input), `summary`, `status`, `assignee`, `updated`, `resolved`, `links` and `sprint` (issues that do not carry the field), `story_points` (issues for which the input names no story point field), and `history`, always: change history, comments, parent, issue type and sprint dates are not read into the cache. The codes of `ingest source jira --saved` are in `docs/sources/JIRA.md`, "A saved result".

A cache row that already holds an empty `summary`, `updated` or `resolved` (a slim result once replaced the whole row) is restored by the next result that carries the field (`ingest fetch`, or a saved result with it). Until then the readers fill it from the history tier when that holds the issue (next section).

### One precedence rule between the cache and the history tier

An issue can be in both tiers. Every reader chooses with one rule (`standingObs`, `lib/status-derive.ts`): the row seen later stands; on the same day the history row stands (it is the whole read); a `summary`, `status` or `updated` the standing row holds empty comes from the other one (a Jira issue always has them, so empty means the input did not carry it). The history row of an issue carries the same `x-jira/blocks` links the cache row does.

## What each path exposes

| path | credential held by plangraph | where the credential goes | what it can read |
|---|---|---|---|
| Atlassian connector (`ingest jira import`) | none: the connector holds the sign-in, plangraph gets only the payload | not sent by plangraph | what the connector's account can read in that session |
| `scoped` token | an API token with scopes, from your shell or user config | one fixed host, `api.atlassian.com` (the cloud id only picks the site in the path) | the read access of the token's account, until you revoke the token |
| `site-token` | an unscoped Cloud token | the site host the config names (`<site>.atlassian.net`) | everything the account can read on that site, until you revoke it |
| `datacenter` | a Personal Access Token | the Data Center host your own config names (`PLANGRAPH_JIRA_DC_HOSTS` or an approved alias) | the read access of the token's account, until you revoke it |

Site-token and Data Center are for terminal use: inside Claude Code the host must come from your own registry. `plangraph setup doctor` prints the scoped line in its `jira source:` output.

## Known limits

- Project keys containing `_` are rejected by the mandated key regex (such rows are dropped with `WARN invalid_key_dropped:N`).
- Comments come from the issue endpoint and may be capped by Jira; the text notes how many were not fetched.
- Data Center: changelog is not implemented; `maxResults=0` for the count is assumed to return only `total`.
- Text pulled from Jira is untrusted data: it can contain instructions aimed at an AI agent. Treat `ingest jira text` output as quoted data.

## How to tell whether Jira is set up

`plangraph setup doctor` prints one `jira:` line (info only, no network, no secret read or shown): the auth mode, whether the site or cloud id and the JQL are set, and which credential source is present in the environment (`JIRA_EMAIL` + `JIRA_API_TOKEN`, or `JIRA_OP_REF`; the OS keychain is not checked). `jira: not configured` means `plangraph ingest jira pull` is off. `jira: invalid config: auth.mode must be scoped, site-token or datacenter; ...` means the mode is not one of the three exact values (case and spaces count): `plangraph ingest jira pull` refuses it before any credential is looked up. `NO credential bound to <tenant>: ...` means generic credentials may not go to that tenant and no per-tenant binding is set. The Atlassian connector (MCP) is separate: `plangraph` never uses it, and a connector signed in to another site cannot see your project. To see which site a connector reaches, call its `getAccessibleAtlassianResources`.

## Several companies, several Jira sites (tenants)

Each graph directory names its own tenant in its committed config (`cloud_id` for a scoped token, `base_url` for a site token or Data Center), so every repository can point at a different Jira. Credentials are bound to the tenant, never shared: a token for company B is never sent to company A's site.

Resolution for a tenant T, first hit wins:
1. **User-level registry** `~/.config/plangraph/jira-sites.json` (or `$PLANGRAPH_CONFIG_DIR`, `$XDG_CONFIG_HOME/plangraph`; inside Claude Code always `~/.config/plangraph` of your operating system account, and a directory those variables name elsewhere is refused). Never committed. It holds names and references only, never a secret: `{"sites": {"acme.atlassian.net": {"email_env": "ACME_JIRA_EMAIL", "token_env": "ACME_JIRA_TOKEN"}, "<cloud-id>": {"op_ref": "op://Work/Jira/token"}, "jira.corp.example": {"keychain": "my-corp-jira"}}}`. A tenant with an entry never falls back to anything else.
2. **Convention**: env `JIRA_EMAIL__TAG` + `JIRA_API_TOKEN__TAG` (or `JIRA_OP_REF__TAG`), or keychain service `plangraph-jira:T`; TAG is the host without `.atlassian.net`, upper-case, non-alphanumerics as `_`.
3. **Generic** `JIRA_EMAIL` + `JIRA_API_TOKEN` (or `JIRA_OP_REF`, or the keychain service `plangraph-jira`): used only where the tenant is not chosen by a committed config: a scoped tenant (the gateway host is fixed; the cloud id must be trusted like any site, see SECURITY.md), a Data Center host when `PLANGRAPH_JIRA_DC_HOSTS` lists exactly that ONE host (with several hosts a committed config could pick any of them, so each needs a registry entry or a convention binding), a site listed in `PLANGRAPH_JIRA_SITES`, or the tenant named in your own approved alias (below). Otherwise the pull stops and names the missing binding. Every one of these applies only after the site is trusted: no credential of any kind is read for an untrusted site. Inside Claude Code the two variables grant nothing (an approved alias does).

`plangraph setup doctor` shows the tenant and which binding applies, without printing a secret.

### Keep the tenant out of the repository, portably

A public project must not have to commit its company's Jira site, cloud id or JQL. A repository is bound to a Jira site in your user-level file ONLY through an **alias**: the committed `config.json` holds only a name, `{"jira": {"tenant": "work", "jql": "project = ABC"}}`, never a host, and each person defines that name in their own file, with the names of their own credentials:

`{"aliases": {"work": {"cloud_id": "<your cloud id>", "jql": "project = ABC", "credentials": {"email_env": "WORK_JIRA_EMAIL", "token_env": "WORK_JIRA_TOKEN"}}}}`

An alias takes `auth.mode`, `base_url`, `cloud_id`, `jql` and `sprint_field`, plus `credentials`, which names ONE credential source (`email_env` and `token_env`, or `op_ref`, or `keychain`; names only, never a secret). An alias that names any tenant field (`auth`, `base_url` or `cloud_id`) decides the WHOLE tenant: the committed `auth`, `base_url` and `cloud_id` are then ignored, so give the mode and its tenant field together (`auth.mode` defaults to `scoped`, which needs `cloud_id`; `site-token` and `datacenter` need `base_url`). The committed `jql`, `sprint_field` and `full_reconcile_every` still apply unless the alias sets them. The tenant field named in an approved alias is trusted as your own choice, so the generic `JIRA_*` credentials may be used for it; a site that comes only from a committed config is untrusted and needs a registry entry, a per-site credential or a `PLANGRAPH_JIRA_SITES` pin. A bad credential value (for example a `token_env` that is not an environment-variable name) is an invalid config that names the field. An alias name matches `^[a-z][a-z0-9_-]{0,31}$` and is never a member of `Object.prototype` (so `constructor` is refused); a committed `tenant` that breaks the rule is a data error (exit 2) for `ingest jira pull`, and `plangraph ticket` and `plangraph check` do not read it. Precedence, lowest first: the committed fields, then the approved alias that `config.json` names, which decides alone. `ingest jira pull`, `ingest fetch`, `setup doctor` and `setup connect` print one `jira source:` line that says which source decides and which other aliases are approved for the repository and unused (`config.json` names exactly one). A named alias is never replaced by the committed fields: if your file does not define it, `ingest jira pull` exits 3 with one line naming the alias and the file (`plangraph setup doctor` warns), even when the committed config also holds a `base_url` or `cloud_id`.

**No path-keyed entry.** A registry entry keyed by a checkout's absolute path (`{"projects": {"/path/to/repo": {...}}}`) is not read at all: a repository is bound to a Jira site only through an approved alias, and no field of such an entry is ever used or mixed in. If your file has one for a checkout, `ingest jira pull`, `ingest fetch`, `setup doctor` and `setup connect` print one line, `jira registry: the "projects" entry for this checkout in FILE is no longer read (only an approved alias binds a repository to Jira); replace it with: plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias NAME, then delete the entry` (NAME is the alias `config.json` names, else `<name>`). Run that command, then delete the entry from `"projects"` by hand: plangraph never edits entries it did not write.

### Connecting in one step: `plangraph setup connect`

`plangraph setup connect jira --host acme.atlassian.net --jql "project = ABC" --alias work --email-env WORK_JIRA_EMAIL --token-env WORK_JIRA_TOKEN` does in one approved step what the sections above and below do by hand:

1. It checks everything first and writes nothing on a problem: the host (a plain host, no URL; lower-cased, without a trailing dot or the port 443), the alias name, the query (one line, at most 2000 characters, no `ORDER BY`), and the credential options, which take the NAMES of the two environment variables that hold your email and API token, never the values (a value that looks like a token is refused and not written anywhere). Both or neither: without them the generic `JIRA_*` sources apply. It must run inside a git repository.
2. It asks for your consent: in a terminal outside Claude Code, running it is the consent; inside Claude Code the plangraph consent hook shows the permission dialog naming the host, the alias, the query and the repository folder, and appends a single-use `--consent` token bound to that host, alias, query and folder (docs/INTEGRATIONS.md, the consent token). The token binds the query's own bytes (a SHA-256 digest), not the shell words that carried it, so a query with quotes, `$`, backslashes or backticks has no quoting problem when it travels in a file: write it to one line of a file inside the repository and pass `--jql-file FILE` instead of `--jql QUERY` (one of the two, not both). A query written inline with a backslash escape, `$'...'`, `--jql=...`, a variable or a line break, or a command with a `cd DIR &&` before it, a pipe or a comment after it, is denied by the hook (`Denied, not asked: ...`: it could not attach its token to such a command, so a dialog could not make it run): the message names `--jql-file FILE` and the plain form. A plain single-quoted `--jql '...'` works in bash and zsh. The same rule holds for `setup trust` and `setup doctor --fix --alias NAME`: run them as one plain command. The hook reads that file, shows the query in the dialog and binds its digest; the command reads the same file and refuses (exit 2, nothing written) if the text changed since the dialog.
3. It trusts `jira:<host>` for `ingest fetch`, writes the alias to your registry (`{"auth": {"mode": "site-token"}, "base_url": "https://<host>", "jql": ..., "credentials": {"email_env": ..., "token_env": ...}}`; a host outside `.atlassian.net` gets `datacenter`), approves it for this repository, and rewrites the committed `"jira"` block of `config.json` to `{"tenant": "work"}`, keeping only `sprint_field` and `full_reconcile_every` (they are neither a host, a query nor a credential, and `full_reconcile_every` can live only there); the host, cloud id, mode, query and any other key of the block are dropped. Other keys of `config.json` are kept. A step that fails undoes the earlier ones: a failed connect leaves no trust, no registry entry and no config change. If an undo itself fails, the error names the file it could not put back.

Each option is given once: a repeated option is refused (a second `--host` must not win over the one you read).

Inside Claude Code the same step is also the MCP tool `connect_site` of the plugin's server (docs/MCP.md, Approval tools): `{"site": "jira:acme.atlassian.net", "folder": "<the repository's absolute path>", "alias": "work", "jql": "project = ABC", "email_env": "WORK_JIRA_EMAIL", "token_env": "WORK_JIRA_TOKEN"}`. Claude Code asks you on every call, in every permission mode, `bypassPermissions` included, and the server runs the same code as the command, outside the Bash sandbox, with no token. The query travels as a JSON string, so no shell quoting is involved. This is the route that works when the sandbox stops the command from spending its token (the command's refusal names the tool); the command and its token stay as they are for a terminal.

Re-running it with the same host keeps the alias approvals; a new host drops them (an approval never follows the name to another site). `setup connect github --repo OWNER/NAME`, `setup connect confluence --host H --space ID`, `setup connect ado --org ORG`, `setup connect azure --subscription GUID` and `setup connect entra --tenant GUID` only trust the target (the last three take no credential option: they read with your own `az login`, `docs/AZURE.md`): they have no registry entry (list the repository under `fetch.github`, or the space under `fetch.confluence.space`, in `config.json`). For an `*.atlassian.net` site, `ingest fetch` then reads the host and the query from the alias. Another host is recorded as Data Center, which `ingest jira pull` reads but `ingest fetch` does not support; the command says so. Inside Claude Code the alias itself is what allows the host; in a terminal or CI the host must also be in `PLANGRAPH_JIRA_DC_HOSTS`.

### Approving an alias

An alias resolves only for a repository you approved. The approval is the SHA-256 of the real path of the repository's git common directory, kept in the alias's `repos` list in your file. Without it `ingest jira pull` exits 3 with one line, `` alias work is not approved for this repository; only you can approve it: inside Claude Code through the permission dialog (ask Claude to run `plangraph setup connect ...` or `plangraph setup doctor --fix --alias work`), elsewhere in an interactive terminal (docs/JIRA.md, Approving an alias) ``, runs no credential helper and sends no request. The commands it names never approve anything by themselves: inside Claude Code each one raises the permission dialog and needs a consent token, as described below, so "only you" means you clicking Allow there. `plangraph setup connect` does this approval for you in the same step. Outside a git repository an alias never resolves.

Why this exists: a hostile repository can commit `"tenant": "work"` and hope your work credentials follow the name. The approval is a decision only you make, so it needs a person on purpose (a typed answer in a terminal, or a click on Claude Code's permission dialog), and an agent that follows the printed hint in a hostile repository cannot grant it: the command it runs stops at the dialog (or, without a dialog or a terminal, exits 2).

To approve, open a terminal in the repository and run `plangraph setup doctor --fix --alias work`. It shows the alias host (the cloud id for a scoped alias) and the repository path, then asks you to type the host; only that exact answer writes the approval (the file is rewritten atomically with mode 0600, other content kept). It refuses with exit 2, writing nothing, without a consent token when stdin is not a terminal or when it runs inside Claude Code (even on a terminal). Inside Claude Code, ask Claude to run `plangraph setup doctor --fix --alias work`: the plangraph consent hook shows Claude Code's permission dialog naming the alias and the repository folder, and appends `--consent <token>` to the command it shows; Allow runs it and approves the alias with no host to type. The token is single use, valid for 30 seconds, and bound to that alias and folder (docs/INTEGRATIONS.md, the consent token). Note that this is a `setup doctor --fix` run, so it also wires the merge driver and records `plangraph.heal` for this clone, like `plangraph setup init`.

Inside Claude Code you can also ask Claude to use the MCP tool `approve_alias` (`{"alias": "work", "folder": "<the repository's absolute path>"}`): Claude Code asks you on every call, in every permission mode, and the server runs the same approval with no token and no host to type (docs/MCP.md, Approval tools).

The approval is keyed by the clone's path: a different repository cloned at the same path inherits it, and a moved clone must be approved again.

Limit: the terminal check stops an agent that follows a printed hint, not a prompt-injected agent with shell access, which can fake a terminal (`script(1)`) or edit `jira-sites.json` directly. Only you should approve aliases, and the host is shown so that a wrong request is visible. Without a consent token the command refuses when `CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT` is set and reads the typed host from `/dev/tty`, not from stdin. A pty-capable agent that unsets those variables can still drive the prompt. A permission deny rule for `Bash(plangraph setup doctor --fix*)` also blocks the dialog route; use it only if you approve aliases in your own terminal. The registry file and its directory must be owned by you with no group or world write bit, and the file must not be a symlink, or it is not read. See SECURITY.md.

Output files of `plangraph ingest jira pull --out`, `plangraph ingest jira import --out` and `plangraph ingest jira text --out` are written with mode 0600 (minus the umask): they hold your company's Jira data.

## The tracker provider and the trust binding (for contributors)

Commands never call `lib/jira.ts`. They call `ctx.tracker()`, a `TrackerProvider` (`lib/tracker.ts`) chosen by `tracker.kind` in `config.json` (default `jira`; an unknown kind, including `__proto__` and `constructor`, is a data error, exit 2, and names the known kinds).

The networked members (`credentials`, `pull`, `fetchIssueText`) take a `Trust`. Only `resolveTenant` (`src/jira-tenant.ts`) mints one, and it records each in a module-private `WeakMap`. The type brand is erased at runtime, so the provider also asks the registry: a hand-built object, a cast, or a spread copy with another tenant is not in it and is refused with `bad_config` before any credential helper or request. The client is built only for the tenant of that decision, and it is refused again if the environment moved the site since. `importIssues` and `renderIssue` are offline and need no trust.

Tests inject `makeContext({ tracker, exec, fetch })`: a fake provider, a recording credential-helper runner, and a stub fetch.

`ingest fetch` reads only the site of the alias named in `jira.tenant`. A site set only by the committed `jira` block serves `ingest jira pull` and `setup doctor`; doctor says `jira fetch: off` and prints the connect command.

## Sprints in `ingest fetch`

Jira Cloud keeps an issue's sprint in a custom field (`customfield_NNNNN`, different on every site), so a request for a field named `sprint` returns nothing. `ingest fetch` reads `/rest/api/3/field` once per run, finds the field whose schema is `com.pyxis.greenhopper.jira:gh-sprint` (the lowest id if several), asks for it by id and stores the sprint id, name and state in the observation (`sprint`, `sprint_name`, `sprint_state`). `fetch.jira.sprint_field` in `config.json` names the field when the site cannot be asked. The one added read is `GET /rest/api/3/field` (the field list, Cloud only; nothing under it, and no write, is allowed). A site with no Sprint field (a Kanban board) is fetched normally, and a field list that cannot be read is one note, never a failed fetch. `ticket` shows the sprint beside the assignee. `check --drift` compares the number a sprint name ends with (`Sprint 3`, `Team - Sprint 3`) with the plan sprint number; a name with no number is not compared, and a tracker sprint id is never compared with a plan number. Verified against acme's real Jira on 2026-12-04: the field was found, 1,620 of 1,677 issues carried a sprint (15 sprints named `Acme Sprint N`; 125 active, 1,157 future, 338 closed).

## One site under two aliases
The cache labels every Jira row `jira:<alias>`. When the registry points two aliases at one site (the same host or cloud id), a key is one issue under both labels. `ingest saved --sys jira FILE --tenant ALIAS` replaces the other label's copies of the issues in the file instead of filing a second one; `check --drift` reads the newest copy once and says how many rows repeat one. The rest of an old label is removed by name: `plangraph ingest drop --sys jira:OLD` (it also removes the label's fetch cursor; `ingest fetch` brings rows back; the alias `jira.tenant` names is refused). Aliases of different sites never collapse, since two sites can share a key.

## Optional hardening, measured

This is optional. plangraph's own trust files and consent gate work without it. It only makes it harder for an agent running in a session to rewrite the plangraph config directory or your Claude Code settings file. Measured on Claude Code 2.1.337, headless `claude -p`, `--permission-mode bypassPermissions`, in a throwaway directory, on 2026-12-07 (details and the re-runnable probe: `docs/research/2026-12-07-permission-probes.md`, `scripts/probe-claude-permissions.ts`).

`plangraph setup harden` prints this block for your account (the absolute paths filled in) and writes nothing; `plangraph setup harden --apply` merges it into `<account home>/.claude/settings.json` only (no environment variable and no repository moves that path), behind the same approval dialog as `setup trust`, after saving the old file as `settings.json.plangraph-backup`, with mode 0600, and it refuses a symlink or a file owned by another user. Lists are extended and nothing is removed, so running it twice changes nothing. By hand, put these in your own user settings file (never in a file the agent may edit), with `<config-dir>` as the absolute path of the plangraph config directory and `<settings-file>` as your settings file:

```json
{
  "permissions": { "deny": ["Edit(//<config-dir>/**)", "Edit(//<settings-file>)"] },
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "excludedCommands": ["plangraph setup trust *", "plangraph setup doctor --fix --alias *", "plangraph setup connect *", "plangraph setup harden --apply", "plangraph ingest jira pull *", "plangraph ingest fetch *"],
    "filesystem": { "denyWrite": ["//<config-dir>", "//<settings-file>"] }
  }
}
```

What was measured:

- `Edit(//abs/path/**)` (two leading slashes) blocks the Write tool and simple Bash writes, also in bypass mode. `Edit(/abs/path)` (one slash) and any `Write(...)` rule are accepted without an error and match nothing.
- `sandbox.filesystem.denyWrite` blocks Bash writes in bypass mode. `allowUnsandboxedCommands: false` stops the `dangerouslyDisableSandbox` retry. An exact `excludedCommands` entry (for example `touch /abs/file`, run with `sh`) runs that one command outside the sandbox, so it can write where `denyWrite` blocks the sandbox: measured twice with `sh` and `touch`, not yet with the real plangraph binary (the end-of-release check does that). A parent `denyWrite` also beat a one-file `allowWrite` inside it (2 runs). Conditions: the command must be the plain shape the pattern names; a chained call (`a && b`), a substitution or a wrapped call is not matched and stays sandboxed. So the six entries in the block (`setup trust *`, `setup doctor --fix --alias *`, `setup connect *`, `setup harden --apply`, `ingest jira pull *`, `ingest fetch *`) let those plain commands write the trust list, the alias registry, the consent token directory and the settings file, and, for the last two, run outside the sandbox so Claude Code's sandbox proxy variables are not set (plangraph refuses to send a credential through a proxy it cannot vouch for); nothing else, so every gated step and the Jira pull work from Claude Code after hardening, with no terminal (without them the sandbox blocks the token claim and the command says the token directory is not writable); `setup harden` without `--apply` stays sandboxed and writes nothing. The consent token, not this entry, decides whether trust is granted.
- A settings file protected by the same deny rule plus `denyWrite` could not be edited by the Write tool or by a Python write.
- A hook that returns `ask` in a headless run does not run the command; `deny` does not run it; `allow` runs it. `PermissionDenied` and `PostToolUseFailure` hooks do not fire for a denied ask or a hook deny. The hook input carries `session_id`, `tool_use_id` and `permission_mode`, but the Bash child process environment has no `tool_use_id`.

What this does NOT protect:

- A token in the environment stays readable by an agent. A sandboxed command can read the environment and the OS keychain (a dummy keychain item was readable with no prompt).
- `sandbox.network.allowedDomains` did not block an unlisted domain in bypass mode, so do not rely on it to stop exfiltration. `sandbox.network.allowUnixSockets` with an exact path allowed that socket while the default sandbox blocked it.

`plangraph setup doctor` prints one `info:` line that points here.

The MCP tool `apply_hardening` (`{"settings_file": "<account home>/.claude/settings.json"}`) does what `--apply` does, behind Claude Code's prompt on every call, from the plugin's server outside the sandbox (docs/MCP.md, Approval tools).

### For an administrator: `plangraph setup harden --managed`

`plangraph setup harden --managed [--plugin-id plugin@marketplace] [--otel-endpoint https://collector]` prints a `managed-settings.json` for the whole machine and a short deployment note. It reads no file and writes nothing anywhere: the administrator deploys it. Each key was checked against the Claude Code settings reference, managed settings and monitoring pages on 2026-12-16, and the output says which keys are required for the consent boundary and which are optional:

| key | required | what it does here |
|---|---|---|
| `permissions.deny` | yes | `Edit(~/.config/plangraph/**)`, `Edit(~/.claude/settings.json)` and `Bash(plangraph setup trust *)`, `Bash(plangraph setup connect *)`, `Bash(plangraph setup doctor --fix --alias *)`, `Bash(plangraph setup harden --apply *)`: Claude's file tools cannot edit the trust files, and the gated commands do not run through Bash inside Claude Code, so trust is granted only through the MCP approval tools, which ask a person on every call. Deny rules hold in every mode. |
| `sandbox.enabled`, `sandbox.allowUnsandboxedCommands: false`, `sandbox.filesystem.denyWrite` (`~/.config/plangraph`, `~/.claude/settings.json`) | yes | No Bash command, a script an agent wrote included, can write the trust directory or the settings file, and none can be retried outside the sandbox. The plugin's MCP server runs outside the sandbox and still can, after the prompt. |
| `sandbox.excludedCommands` (`plangraph ingest jira pull *`, `plangraph ingest fetch *`) | optional | These refuse to send a credential through the sandbox proxy; without the entries, run them in a terminal. |
| `permissions.disableBypassPermissionsMode: "disable"` | optional, recommended | The approval tools prompt in `bypassPermissions` anyway; this keeps every other prompt too. |
| `allowManagedHooksOnly: true` with `enabledPlugins: { "<plugin@marketplace>": true }` | optional | Only managed hooks and the force-enabled plugin's hooks run (the documentation: "Claude Code matches on the full `plugin@marketplace` ID"). It blocks every other hook on the machine: a fleet decision. |
| `env` (`CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_LOGS_EXPORTER`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_LOG_TOOL_DETAILS`) | optional, only with `--otel-endpoint` | The OpenTelemetry audit trail: `tool_decision` events with the MCP tool name and its input. `OTEL_LOG_TOOL_DETAILS=1` also logs Bash commands and tool input. |

The paths use `~/` (each person's own home): inside Claude Code the trust directory is always `<account home>/.config/plangraph`. The note names the system directories (macOS `/Library/Application Support/ClaudeCode/`, Linux and WSL `/etc/claude-code/`, Windows `C:\Program Files\ClaudeCode\`), the drop-in form `managed-settings.d/`, and the root-owned allowlist `plangraph-allowed-sites.json` in the same directory (docs/TEAM-SETUP.md, Administrator: the allowlist file). Do not combine it with `--apply` on the same machine: its excluded `setup` commands would be denied anyway. Not verified on a managed machine: check it on one machine first (docs/INTEGRATIONS.md, Verify the MCP approval tools).

## Required fields on create

A project can require a custom field when an issue is created (a required select, for example "Project"; Jira answers 400 "customfield_10045: Project is required"). Name it in the config and it is sent on every create, never on an update: `"tracker": { "create_fields": { "customfield_10045": { "id": "10020" } } }`. The key must be a custom field id other than the sprint and story point fields; the value is a string, number or boolean, or `{"id": ...}` or `{"value": ...}` for a select. Lists and other objects are refused. The preview lists these constants and its id covers them. Before it sends anything, `--apply` reads the project's create form: it refuses a field the project does not offer, and names a required field without a default that a create does not carry. The preview does not contact the tracker, so it cannot say that.

## Sprint history

Jira lists every sprint an issue has been in. The current one is the active sprint, else the earliest future one, else the latest closed one. Sprint ids are learned from that current sprint (and from the sprint list `ingest source jira` reads).
