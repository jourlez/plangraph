# Source settings in `config.json`

`plangraph ingest source` reads its settings from two keys of `config.json`: `sources` (what to read) and `identity` (how people are named and what is stored about them). The code is `lib/sources/config.ts`; the run is `docs/sources/INGEST.md`. Keys are `snake_case`. A key that is not listed here is a problem (so a typo cannot turn a setting off in silence), and a problem names the key path and never the value. A bad config stops the command with exit 2 before anything is read.

```json
{
  "sources": {
    "jira":  { "site_url": "https://acme.atlassian.net", "projects": ["ACME", "WEB"] },
    "git":   { "roots": ["repos"], "stats": "files" },
    "docs":  { "text_kinds": ["adr", "readme"] },
    "ado":   { "org": "acme", "projects": ["platform"] },
    "confluence": { "spaces": ["ENG"] },
    "github": { "repos": ["acme/orders-api"], "token_env": "ACME_GH_TOKEN" },
    "settings": {},
    "azure": { "subscriptions": ["875e4e61-beb3-4392-a4b7-f207d0a83614"] },
    "sharepoint": { "tenant": "11111111-2222-3333-4444-555555555555", "sites": ["https://acme.sharepoint.com/sites/engineering"] },
    "entra": { "tenants": [{ "tenant": "11111111-2222-3333-4444-555555555555", "label": "Acme retail", "brand": "retail", "env": "prod", "kind": "customer", "roles": { "<client id>": "spa" } }] }
  },
  "identity": { "store_identifiers": false, "domains": ["acme.example"], "external": ["pat@vendor-corp.example"] }
}
```

A source whose key is absent is not configured: `ingest source SRC` for it exits 2, and `ingest source all` skips it. `git` and `docs` need no key at all (their roots default to the workspace root); an empty section `{}` is a configured source with every default.

| Section | Needs | Page |
|---|---|---|
| `jira` | a trusted Jira site | [JIRA.md](JIRA.md) |
| `git`, `docs` | local clones | [GIT.md](GIT.md) |
| `settings` | local clones | [SETTINGS.md](SETTINGS.md) |
| `openapi` | local clones or spec files | [OPENAPI.md](OPENAPI.md) |
| `sql` | local `.sqlproj` projects | [SQL.md](SQL.md) |
| `catalog` | local files | [CATALOG.md](CATALOG.md) |
| `symbols` | SCIP index files | [SYMBOLS.md](SYMBOLS.md) |
| `confluence` | a trusted Atlassian site | [CONFLUENCE.md](CONFLUENCE.md) |
| `sharepoint` | a trusted tenant | [SHAREPOINT.md](SHAREPOINT.md) |
| `ado` | a trusted organization | [ADO.md](ADO.md) |
| `github` | trusted repositories and a token variable | [GITHUB.md](GITHUB.md) |
| `azure` | trusted subscriptions | [AZURE-SOURCE.md](AZURE-SOURCE.md) |
| `entra` | trusted tenants | [ENTRA.md](ENTRA.md) |

Other top-level keys of `config.json`: [CONFIGURATION.md](../CONFIGURATION.md).

## `sources.jira`

The site and credentials are not here: `jira.tenant` (an alias) and `setup connect jira` decide them, exactly as for `ingest fetch` (docs/JIRA.md). Only a site that is trusted on this machine is read.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `site_url` | `https://` origin, no path, user name, port or query | the `base_url` of a site-token or Data Center alias | the address used for the browse links in `src.url`; required in scoped mode (the gateway does not say it) |
| `projects` | list of Jira project keys | every project the account can read | only these projects are loaded |
| `jql` | a JQL condition, at most 1,000 characters, no `ORDER BY` | none | added to every issue search of a project as `project = "KEY" AND (jql)`: for a project several customers or teams share (`cf[10045] = "Acme"`). When it is absent, the history source uses the query of the connected alias (without its `ORDER BY`), and `projects` defaults to the projects that query names. |
| `remote_links` | boolean | true | read each issue's remote links (one request per issue) |
| `reconcile` | boolean | false | in a delta read, also compare the keys Jira still has with the stored keys |
| `overlap_minutes` | 0 to 1440 | 10 | minutes subtracted from the watermark |

## `sources.git` and `sources.docs`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `roots` | list of folders (at most 50) | the workspace root | clone folders, or folders that hold clones (walked up to four levels down). A relative folder is taken from the workspace root. `--root PATH` replaces the list for one run. `sources.docs.roots` defaults to `sources.git.roots` |
| `stats` (git) | `lines`, `files`, `none` | `lines` | what to read of each commit's change (docs/sources/GIT.md) |
| `projects` (git) | list of tracker project keys | `sources.jira.projects` | the keys that count as ticket keys in commit messages |
| `tracker` (git) | name | `jira` | the tracker the keys belong to |
| `files` (docs) | list of file paths (at most 500 characters each), or `{"path": ..., "as": NAME}` | none | extra text files outside any clone (a release checklist, an exported page; `.md`, `.mdx`, `.markdown`, `.txt`). A relative path is taken from the workspace root. They form the unit `local/files`: one `doc` row each (id `local/files:<absolute path>`), ticket keys in the text become `documents` edges. With `as` (a relative name such as `map.md`, used once) the row is `local/files:NAME` and holds no path of this machine; adding `as` to a file already loaded marks its old row gone. A link, a folder, a secret file, a non-text file or a missing path is excluded and reported as an open item; a file over 4 MiB gets a row without text. |
| `max_docs`, `max_text_bytes`, `text_kinds`, `last_modified` (docs) | see docs/sources/GIT.md | adapter defaults | how much of each document is read and kept |
| `indexes`, `roots`, `max_symbols`, `members` (symbols) | see docs/sources/SYMBOLS.md | none (`indexes` is required) | SCIP index files to read (produced by the project's own indexer; plangraph never runs one), the clones that tie an index to a repository, the rows kept per index (default 200000), and whether members of types are kept (default false) |

The graph directory itself is never read as a clone, even when it is its own repository.

## `sources.confluence`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `spaces` | list of space keys, 1 to 100, required | | one unit per space |
| `max_pages` | 1 to 1000000 | 5000 | pages read per space; a larger space keeps the most recently modified ones and gets a `limit` open item |
| `body_format` | `storage` or `atlas_doc_format` | `storage` | which body Confluence returns |
| `max_text_bytes` | 1024 to 4194304 | 200000 | text kept per page |
| `labels` | boolean | true | read each page's labels (one request per page) |
| `overlap_minutes` | 0 to 1440 | 10 | minutes subtracted from the watermark |
| `reconcile_days` | 0 to 365 | 7 | days between the passes that find deleted and moved pages; 0: every run |

## `sources.github`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `repos` | list of `owner/name`, required | | the repositories to read |
| `token_env` | name of an environment variable, required | | holds the token; a token written here is refused |
| `since` | date or time | none | ignore pull requests last updated before it |
| `tracker` | tracker name | `sources.git.tracker`, else `jira` | the tracker the ticket keys belong to |
| `deployments` | boolean | true | read environments and deployments |
| `max_deployments` | 1 to 5000 | 500 | newest deployments per repository |

Permissions, limits and errors: [GITHUB.md](GITHUB.md).

## `sources.settings`

Setting names, never values (docs/QUERY.md section 3a). `{}` reads the clones of `sources.git.roots` with every default; absent, the source is not configured.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `roots` | list of folders (at most 50) | `sources.git.roots` | clones to read |
| `max_files` | 1 to 200000 | 20000 | files read per repository; settings files are kept first, and more is a `limit` open item |

Files over 1 MB are not read. A `.env` file, `secrets.json` and key files are never opened.

## `sources.openapi` and `sources.catalog`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `specs` (openapi) | list of file paths or `{path, provider, strip_prefix}` | none | API contracts: OpenAPI or AsyncAPI JSON, protobuf `.proto`, GraphQL SDL (docs/sources/OPENAPI.md) |
| `aspnet_routes` (openapi) | list of `{provider, strip_prefix}` | none | repositories whose ASP.NET routes are read from C# (docs/sources/OPENAPI.md) |
| `roots` (openapi) | list of folders (at most 50) | `sources.git.roots` | the clones read for consumers |
| `scan_clients` (openapi) | boolean | false | read the code of every clone for calls |
| `max_scan_files` (openapi) | 1 to 100000 | 3000 | code files read per repository |
| `roots` (catalog) | list of folders (at most 50) | `sources.git.roots` | clones to read for descriptors, CODEOWNERS and committed SBOMs |
| `files` (catalog) | list of file paths | none | extra Backstage descriptor files (YAML) |
| `sbom` (catalog) | list of file paths | none | CycloneDX JSON files |
| `edge_files` (catalog) | list of file paths | none | JSON Lines edge files exported by other tools (docs/sources/CATALOG.md) |

A relative path is taken from the workspace root. `"catalog": {}` reads the clones only.

## `sources.sql`

| Key | Type | Default |
|---|---|---|
| `projects` | list of `.sqlproj` paths, 1 to 100, required | |
| `default_schema` | name | `dbo` |
| `roots` | list of folders | `sources.git.roots` |
| `scan_clients` | boolean | false |
| `max_scan_files` | 1 to 100000, per repository | 10000 |
| `max_file_bytes` | 1024 to 67108864 | 8388608 |
| `branches` | object: repository name or id to branch | none |

Meaning, output and limits: [SQL.md](SQL.md).

## `sources.ado`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `org` | organization name | required | the trust target is `ado:ORG` (`setup connect ado --org ORG`) |
| `projects` | list of project names | every project the login can list | |
| `branch_stats`, `definitions` | boolean | adapter defaults | the two optional extra reads (docs/sources/ADO.md) |
| `caps` | `threads`, `comments_per_thread`, `comment_chars`, `commits_per_pr`, `recent_runs`, `definition_bytes`, `description_chars`: whole numbers from 1 to 100 times the default | adapter defaults | bounds on what is kept of each pull request, pipeline and file |
| `keys` | `pattern` (a regular expression), `tracker`, `ignore` (list of key prefixes) | `\b[A-Z][A-Z0-9]+-\d+\b`, `jira`, the adapter's list | which words in a pull request are tracker keys |

## `sources.azure`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `subscriptions` | list of subscription ids (GUIDs), required | | each is read only when `azure:GUID` is trusted (`setup connect azure --subscription GUID`); an untrusted one is refused with that command and the others are still read |
| `env_rules` | list of `{ "match": "subscription" or "group" or "name" or "tag", "pattern": REGEX, "tag": NAME (only for `tag`), "env": "prod" or "qa" or "dev" or "uat" or "staging" or "sandbox" or "nonprod" }` | none | organization rules for the environment of a resource; they decide before tags and names (docs/sources/AZURE-SOURCE.md). A pattern that can backtrack badly is refused |
| `concurrency` | 1 to 16 | 4 | apps read at once |

Resources are tied to repositories through the repository rows already in the history (a tag value that names exactly one repository).

## `sources.sharepoint`

`tenant` (the directory id, a GUID) and `sites` are required. The source is read only when `sharepoint:GUID` is trusted (`setup connect sharepoint --tenant GUID`). Full page: [SHAREPOINT.md](SHAREPOINT.md).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `tenant` | GUID | | the tenant the token is asked for (stored lower-case) |
| `sites` | list of site addresses, required | | `https://<name>.sharepoint.com/sites/<site>` (or a `/teams/` or `/personal/` address; `.us`, `.cn`, `.de` hosts too); each is one unit, listed once |
| `caps.max_files` | 1 to 1000000 | 20000 | files read per document library; more is a `limit` open item and no watermark |
| `caps.max_text_bytes` | 1024 to 2000000 | 200000 | text kept per document |

## `sources.entra`

`tenants` is required: a list of directories. Each is read only when `entra:GUID` is trusted (`setup connect entra --tenant GUID`).

| Key | Type | Meaning |
|---|---|---|
| `tenant` | GUID | the directory id (required, stored lower-case, listed once) |
| `label` | text | the name shown when the directory cannot be read |
| `brand`, `env` | short words | what the tenant does not say about itself: for example `retail` and `prod` |
| `status` | `active` or `retired` | default `active` |
| `kind` | `workforce` or `customer` | used only when the organization answer does not say |
| `roles` | `{ CLIENT-ID: ROLE }` | the declared role of an app registration, which wins over the derived one |

## identity

| Key | Type | Default | Meaning |
|---|---|---|---|
| `store_identifiers` | boolean | **false** | whether a `person` row carries the emails, logins and ids of the person. False: none is stored in any row, and the identity keys in open items and in `coverage.md` are replaced by a hash. Switching it off removes what an earlier run stored, but for the id of a person no source gives a name: an id made of an email, login or id stays as it is, a new one is made of a hash |
| `domains` | list of email domains | none | the organization's own domains: only these allow the same-local-part merge (docs/INSIGHT.md) |
| `bot_patterns`, `generic_local_parts` | lists | the module defaults | replace the lists of docs/INSIGHT.md |
| `merge`, `keep_separate` | lists of pairs of references | none | a human decision: two identities are one person, or are never merged |
| `external`, `bot` | lists of references | none | the identities that are an external person, or a bot (never counted as owners) |
| `max_share` | number above 0, at most 1 | 0.25 | `check` warns when one person holds more than this share of the names or commits (docs/INSIGHT.md) |

A reference is an email, login, id or name, compared without case.
