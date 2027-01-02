# History tier: row schema (format 4)

The history tier is the part of a graph that holds the whole estate an organization works in: every ticket with its full text, repositories, commits, pull requests, pipelines, cloud resources, identity directories, documents and decisions, each row saying where it came from and when. It lives in `<graph dir>/history/<kind>/<shard>.jsonl`, next to the plan tier (`nodes/`, `events/`, `runs/`, `schedules/`, see `docs/FORMAT.md`), and it is part of format 4. This document is the reference for what a row contains. The code that enforces it is `lib/history/kinds.ts` (the registry every other part is generated from), `lib/history/validate.ts` (the validators) and `lib/history/shards.ts` (the writer); `test/history-docs.test.ts` fails when a kind or a field of the registry is missing here.

Nothing in the schema names an organization, a tracker product or a cloud. Product-specific data lives in `src` and in `x`.

## 1. Envelope

Every row has these fields besides the fields of its kind.

| Field | Type | Required | Meaning |
|---|---|---|---|
| `v` | integer | yes | the schema major version, `1` |
| `kind` | string | yes | one of the kinds in section 3 |
| `id` | string | yes | the stable id, unique within the kind; an id never changes |
| `src` | object | yes | where the row came from: `system` (required), `tenant`, `native_id`, `url`, `conv`, `field_ids` |
| `seen` | time | yes | when the row was last written (see "seen" below) |
| `first_seen` | time | yes | when the row first appeared in the graph |
| `h` | string | yes | `sha256:` and 64 hex digits: the hash of the canonical JSON of the row without `seen`, `first_seen` and `h` |
| `gone` | time | no | set when the source no longer returns the item; the row is kept |
| `x` | object | no | extension fields; every key is `<namespace>.<name>`; never interpreted by plangraph |

`src.conv` names the converter (and its version) when the adapter converted rich text to markdown. `src.field_ids` holds the tracker's own field ids for the custom fields of a `work_item`.

`seen`: a refresh that finds a row with identical content leaves the row, and so its shard, untouched, so a refresh rewrites only the shards that changed. `seen` is therefore the last time the content was written; the record of each retrieval is the `source_run` row. `writeHistoryRows` takes `touch: true` to force it.

`gone`: the writer sets it to the date of the load that no longer found the item (`gone` ids in the call), keeps the earlier date if it was already set, and removes it when the row comes back. Rows are never deleted.

## 2. Conventions

- Encoding: UTF-8, LF, JSON Lines: one object per line, keys sorted at every depth, no spaces, one trailing newline, rows sorted by `id` (plain code-unit order). Two loads of the same rows give byte-identical files.
- Times: ISO 8601 UTC with `Z` (`2026-11-04T15:20:02.282Z`); the source's offset is dropped and the instant kept. Where a field is a "time or date" a date such as `2026-11-04` is also valid.
- Ids: `<system>:<native id>` for rows of a source (`jira:ACME-12`), `<host>/<path>` for repositories, `person:<slug>` for people, and the rule given with each kind. A reference to another row is that row's id.
- Text fields keep markdown. A field of type `text` may be empty; a field of type `string` must not be an empty string.
- Missing is `null` or absent, never an empty string standing for unknown. A required field is present and not null; every other field may be absent or null.
- Secrets: no field may hold a credential. Setting names are stored, never values; a password or key found in a text is removed before it is stored (Secrets, below).
- People: a person is referenced by person id (`person:<slug>`) everywhere; raw names appear only in `person` rows.
- A row may hold only the fields its kind declares plus the envelope; any other field is refused ("unknown field"), so a typo cannot be stored. Extensions go in `x`.
- `kind` is the envelope's field, so no kind has a field of that name: the schema's `resource.kind`, `account.kind` and `directory.kind` are `resource_kind`, `account_kind` and `directory_kind` (as `doc_kind` already was).

### Secrets

A password or key is removed before a row is stored: the value becomes `[secret removed: <rule>]`, and no copy, hash or length of it is kept. This holds for every string of every row except ids, repository and file paths, commit hashes and times. The rules know the formats issuers document (private keys, storage and bus keys, shared access signatures, keys and tokens in a web address, connection-string and address passwords, access tokens of the common services, JSON web tokens) and the places that say a value is a password: a password column of a markdown table, a command-line flag, a quoted literal after `password:`, a test script typing into a password field, a user and password pair, and a value of a strong shape after a word such as `password`.

A value identified in one place is also removed where it is only repeated: within a load, later in the same run, and across the whole graph by `maintain scrub`. This is done for values that cannot be a word or a name (mixed case with digits, a symbol, a long token, or a word followed by digits). The removed values are held in memory only. When the source is read again, a removed value that stands without its context stays removed, because the stored marker is kept where only such a value differs. Ordinary words in that place are an edit and are stored; an edit that itself looks like a password keeps the marker, since nothing of the removed value is kept to tell them apart.

The rule name in the marker and in `maintain scrub` output says what was found:

| Rule | What it matches |
|---|---|
| `private key` | a PEM private key block |
| `storage or bus key` | `AccountKey`, `SharedAccessKey`, `PrimaryKey`, `SecondaryKey` values |
| `shared access signature` | the `sig=` value of a signed address |
| `key in web address` | `code=`, `token=`, `key=` and similar parameters with a long random value |
| `connection password` | `password=` or `pwd=` in a connection string or settings line |
| `address password` | the password in `scheme://user:password@host` |
| `authorization header` | a `Bearer`, `Basic` or `token` value of an `Authorization` header |
| `json web token` | a three-part JWT |
| `github token`, `gitlab token`, `slack token`, `atlassian token`, `azure devops token`, `entra client secret`, `cloud access key`, `google api key`, `payment key`, `mail api key`, `ai api key`, `package token` | the issuer's documented token format |
| `password in a table` | a value under a password, key, secret or token column of a markdown table |
| `password on a command line` | the value of `--password`, `--token`, `--secret`, `-p` with a user, and the like |
| `password typed by a script` | what a test script types into a password field |
| `password in a literal` | `password: "..."` in code |
| `user and password pair` | a user and password written as two code spans with a slash |
| `password or key` | a strong value after a word such as `password` or `api key` |

Example: a stored document line `password=...` that was put there by an older version:

```text
$ plangraph check
error: SECRET_IN_HISTORY history/doc/github_acme_orders-api~5f5219b8/1.jsonl:1: a row holds a password or key: run plangraph maintain scrub (then --write), and rotate the value
$ plangraph maintain scrub
scrub: 1 secret(s) in 1 file(s); nothing written (--write removes them)
connection password: doc github/acme/orders-api:CLAUDE.md
$ plangraph maintain scrub --write
scrub: 1 secret(s) removed from 1 file(s); index rebuilt. Rotate the real ones: they are still readable at their source
connection password: doc github/acme/orders-api:CLAUDE.md
$ plangraph maintain scrub
scrub: no secret in the history tier or the caches
```

Not caught: a password that is a plain word wherever nothing says so; one written in prose or as an unnamed argument of a function call; a value glued to other letters; a repeat that arrives in a later run than the words that identified it, or in text that also changed; an image or a file whose text is not read; ids and paths. Removing a value from the graph does not undo that it is readable at its source: rotate it there.

`plangraph check` reports a row that still holds one (`SECRET_IN_HISTORY`). `plangraph maintain scrub` lists what it finds by rule and row, never the value; `--write` replaces it in the history tier and the caches (files of any size) and builds a new index; a pull request text that was cut stays listed as cut. When `check` has more to say than fits above its summary, it prints a count and `-v` lists all. The plan tier is only reported. Copies made earlier (archives, backups) keep the value: delete them.

## 3. Kinds

There are 31: the 18 kinds of the world-map schema v1.1 (`work_item` to `source_run`) and the thirteen added to it (`directory`, `app_registration`, `user_flow`, `access_policy`, `project`, `workflow`, `field`, `api_operation`, `symbol`, `data_object`, `deployment`, `pipeline_run`, `setting`). In the tables a type of the form `list of T` is a JSON array, `object {a: T, b?: T}` is a nested object whose fields are checked the same way (`?` marks an optional one, an unknown nested field is refused), `id` is a reference to a row of any kind, `person id` is a `person:<slug>` id, and `object` is a free-form JSON object. Fields marked v1.1 are the additions of the v1.1 schema (section 8).

### 3.1 `work_item`

One row per ticket (a tracker issue, task or story). The same shape holds issues of any tracker.

Id: `<tracker>:<key>`, for example `jira:ACME-12`. Shard: `<project>/<n div 1000>` (the number of the key).

| Field | Type | Required | Notes |
|---|---|---|---|
| `tracker` | string | yes | for example `jira` |
| `project` | string | yes | the project key, for example `ACME` |
| `key` | string | yes | for example `ACME-12` |
| `type` | string | yes | the issue type name |
| `hierarchy` | integer | no | issue type level: epic 1, standard 0, sub-task -1 |
| `status` | string | yes | the raw status name |
| `status_category` | `new`, `indeterminate`, `done` | yes | the tracker's own category |
| `resolution` | string | no |  |
| `priority` | string | no |  |
| `summary` | string | yes |  |
| `created` | time | yes |  |
| `updated` | time | yes |  |
| `resolved` | time | no |  |
| `due` | time | no |  |
| `assignee` | person id | no |  |
| `reporter` | person id | no |  |
| `creator` | person id | no |  |
| `labels` | list of string | yes |  |
| `components` | list of string | yes |  |
| `fix_versions` | list of id | yes | `release` ids |
| `affects_versions` | list of id | yes | `release` ids |
| `sprints` | list of id | yes | `sprint` ids, every sprint the item was in, oldest first |
| `epic` | id | no | a `work_item` id |
| `parent` | id | no | a `work_item` id |
| `subtasks` | list of id | yes | `work_item` ids |
| `points` | number | no | story points |
| `estimate_s` | integer | no | seconds |
| `spent_s` | integer | no | seconds |
| `remaining_s` | integer | no | seconds |
| `environment` | text | no |  |
| `security_level` | string | no | rows above a configured level are not exported |
| `links` | list of object {type: string, direction: `out`, `in`, to: id} | yes | for example `{"type":"Relates","direction":"in","to":"jira:SE-495"}` |
| `custom` | object | yes | every non-null custom field by display name; the field ids go in `src.field_ids` |
| `counts` | object {comments: integer, changes: integer, attachments: integer, worklogs: integer, remote_links: integer} | yes | a consistency check against the detail row |
| `workflow` | object {status_id?: string, status_since?: time} | no | `status_since` is when the item entered its status |
| `watchers` | list of person id | no | person ids (v1.1) |
| `voters` | list of person id | no | person ids (v1.1) |
| `derived` | object {time_in_status?: object, cycle_time_s?: integer, reopen_count?: integer} | no | time in each status, cycle time and how often it was reopened (v1.1) |

Index columns: `key`, `project`, `type`, `status`, `status_category`, `assignee`, `parent`, `epic`, `created`, `updated`, `resolved`, `summary`. Indexes: `shard`, `key`, `project`, `status`, `assignee`, `parent`, `updated`, `epic`.

### 3.2 `work_item_detail`

One row per ticket, with the id of the `work_item`, in a separate shard because it holds everything long: the full text, every comment and every change.

Id: the id of its `work_item`. Shard: `<project>/<n div 50>` (a ticket with its full text and every comment is large; 50 of them stay well under the 8 MiB shard limit).

| Field | Type | Required | Notes |
|---|---|---|---|
| `description` | text | no | markdown, the full text; an inline image is the token `![media:<attachment id>]` |
| `comments` | list of object {id: string, author?: person id, created: time, updated?: time, body: text, visibility?: any} | yes | complete, not truncated |
| `changelog` | list of object {id: string, author?: person id, created: time, items: list of object {field: string, from?: any, to?: any}} | yes | complete, oldest first; status transitions are derivable |
| `attachments` | list of object {id: string, filename: string, size?: integer, mime?: string, author?: person id, created?: time, url?: string, sha256?: string, class?: `image`, `video`, `text`, `other`, inline_refs?: list of string, mirror?: object {state: `none`, `mirrored`, path?: string, bytes?: integer}} | yes | metadata only, except text-class attachments, which are mirrored; images and videos are never mirrored (v1.1) |
| `worklogs` | list of object {id: string, author?: person id, started?: time, seconds?: integer, comment?: text} | yes |  |
| `remote_links` | list of object {id?: string, title?: text, url: string, relationship?: string, application?: string} | yes | pull requests, wiki pages, build links |
| `dev` | object | no | the tracker's development panel when it exposes one; adapter-specific |
| `media_refs` | list of string | no | the attachment ids the markdown refers to (v1.1) |

No index columns: the table holds the id, the envelope columns and the row.

### 3.3 `sprint`

A sprint of a board.

Id: `<system>:<native id>`, for example `jira:1587`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |
| `board` | id | no | a `board` id |
| `state` | `future`, `active`, `closed` | yes |  |
| `start` | time | no |  |
| `end` | time | no |  |
| `complete` | time | no |  |
| `goal` | text | no |  |

Index columns: `name`, `board`, `state`, `start`. Indexes: `shard`, `board`, `state`.

### 3.4 `board`

A tracker board.

Id: `<system>:<native id>`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |
| `type` | string | no |  |
| `projects` | list of string | yes |  |
| `filter_jql` | text | no |  |

Index columns: `name`, `type`. Indexes: `shard`.

### 3.5 `release`

A release (a fix version).

Id: `<system>:<native id>`, for example `jira:21433`. Shard: `<project>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `project` | string | yes |  |
| `name` | string | yes |  |
| `description` | text | no |  |
| `released` | boolean | yes |  |
| `release_date` | time or date | no | a date or a time |
| `archived` | boolean | no |  |
| `work_items` | list of id | no | a derived list of `work_item` ids |

Index columns: `project`, `name`, `released`, `release_date`. Indexes: `shard`, `project`, `name`.

### 3.6 `person`

One row per human or bot. The identity map builds them from every git author name and email and every tracker name; a person is referenced by this id everywhere, and raw names appear only here.

Id: `person:<slug>`, for example `person:jane-doe`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `display_name` | string | yes |  |
| `aliases` | list of string | yes | other spellings: git author names, tracker names |
| `identifiers` | list of object {system: string, id_kind: string, value: string} | no | stored only when the organization policy `identity.store_identifiers` is true |
| `active` | boolean | no |  |
| `team` | string | no |  |
| `bot` | boolean | no | true for a bot (v1.1) |

Index columns: `display_name`, `active`, `team`, `bot`. Indexes: `shard`, `display_name`.

### 3.7 `repo`

A source repository: host data, aggregates computed from its history and what its manifests declare.

Id: `<host>/<path>`, for example `azure-devops/<org>/<project>/<repo>`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `host` | string | yes | for example `azure-devops`, `github` |
| `org` | string | no |  |
| `project` | string | no |  |
| `name` | string | yes |  |
| `url` | string | no |  |
| `default_branch` | string | no |  |
| `disabled` | boolean | no |  |
| `size_bytes` | integer | no |  |
| `created` | time | no |  |
| `last_commit` | object {sha: string, date: time, author?: person id} | no |  |
| `commit_count` | integer | no | computed from history |
| `first_commit` | time | no |  |
| `contributors` | list of object {person: person id, commits: integer, first?: time, last?: time} | no | computed from history |
| `branches` | object {count: integer, stale_90d?: integer, protected?: list of string} | no |  |
| `languages` | object | no | file-extension counts |
| `build` | object {frameworks?: list of string, sdk_versions?: list of string, package_managers?: list of string, lockfiles?: list of string} | no | for example `frameworks: ["net6.0"]` |
| `packages` | list of object {ecosystem: string, name: string, spec?: string, resolved?: string, scope?: string, file?: string} | no | direct dependencies from the manifests |
| `codeowners` | list of object {pattern: string, owners: list of string} | no |  |
| `pipelines` | list of id | no | `pipeline` ids |
| `docs` | list of id | no | `doc` ids |
| `policies` | object | no | a summary of branch policy where the host exposes it |
| `tags` | list of string | no | v1.1 |
| `commits_by_year` | object | no | v1.1 |
| `top_level_dirs` | list of string | no | v1.1 |
| `readme_text` | text | no | v1.1 |
| `submodules` | list of object | no | v1.1; the shape is the adapter's |

Index columns: `host`, `org`, `project`, `name`, `disabled`, `commit_count`, `first_commit`. Indexes: `shard`, `name`, `host`.

### 3.8 `commit_ref`

Every commit header of a repository, with the work items its message names. No diffs: git already holds them.

Id: `<repo id>@<sha>`. Shard: `<repo>/<year-month of date>-<0 to 7>` (the digit is the first hex of sha256(id) mod 8; one busy repository adds more than 8 MiB of commits in a month, and this bounds a month at about 64 MiB).

| Field | Type | Required | Notes |
|---|---|---|---|
| `repo` | id | yes | a `repo` id |
| `sha` | string | yes |  |
| `date` | time | yes |  |
| `author` | person id | no | a person id |
| `subject` | text | yes |  |
| `work_items` | list of id | yes | `work_item` ids the message names |
| `files_changed` | integer | no |  |
| `insertions` | integer | no |  |
| `deletions` | integer | no |  |
| `paths` | list of text | no | the paths the commit changed (a rename gives the new name), at most 200 per commit |

Index columns: `repo`, `sha`, `date`, `author`, `files_changed`. Indexes: `shard`, `repo + date`, `sha`, `date`, `author`.

### 3.9 `pull_request`

A pull request with every comment thread. When a shard would pass its size limit, the largest rows in it are stored without `threads` (`comment_count` stays) and the Azure DevOps source writes a `limit` open item.

Id: `<repo id>#<number>`, for example `azure-devops/<org>/<project>/<repo>#12`. Shard: `<repo>/<number div 250>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `repo` | id | yes | a `repo` id |
| `title` | text | yes |  |
| `description` | text | no |  |
| `state` | string | yes | the host's state name |
| `author` | person id | no |  |
| `created` | time | yes |  |
| `closed` | time | no |  |
| `source_branch` | string | no |  |
| `target_branch` | string | no |  |
| `reviewers` | list of object {person: person id, vote?: integer} | no |  |
| `work_items` | list of id | yes | explicit links and keys found in the title or branch |
| `labels` | list of string | no |  |
| `comment_count` | integer | no |  |
| `threads` | list of object | no | all comment text (v1.1) |
| `commit_shas` | list of string | no | v1.1 |
| `files_changed` | integer | no | v1.1 |
| `merge_commit` | string | no | v1.1 |

Index columns: `repo`, `state`, `author`, `created`, `closed`, `target_branch`. Indexes: `shard`, `repo`, `state`, `author`.

### 3.10 `pipeline`

A build or release pipeline with its definition and its recent runs.

Id: `<system>:<native id>`. Shard: `<project>/<first hex of sha256(id)>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `project` | string | no |  |
| `name` | string | yes |  |
| `repo` | id | no | a `repo` id |
| `yaml_path` | string | no |  |
| `triggers` | list of string | no |  |
| `runs` | list of object {window_days: integer, total?: integer, succeeded?: integer, failed?: integer, last_run?: time, last_result?: string} | no | one entry per window (30 and 90 days) |
| `deploys_to` | list of id | no | `resource` ids when the definition declares them |
| `definition` | text | no | the YAML text (v1.1) |
| `recent_runs` | list of object | no | the last 50 (v1.1) |

Index columns: `project`, `name`, `repo`. Indexes: `shard`, `repo`, `name`.

### 3.11 `package`

A package of any ecosystem that a repository pins.

Id: `<ecosystem>:<name>`, for example `nuget:Newtonsoft.Json`. Shard: `<ecosystem>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `ecosystem` | string | yes |  |
| `name` | string | yes |  |
| `feed` | string | no |  |
| `internal` | boolean | no | true when the organization publishes it |

Index columns: `ecosystem`, `name`, `internal`. Indexes: `shard`, `name`.

### 3.12 `resource`

One row per cloud resource, any provider.

Id: `<provider>:<account>/<name>`, for example `azure:0000aaaa/prod-app`. Shard: `<account>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `provider` | string | yes |  |
| `account` | string | yes |  |
| `group` | string | no | the resource group |
| `type` | string | yes | for example `Microsoft.Web/sites` |
| `name` | string | yes |  |
| `resource_kind` | string | no | for example `functionapp,linux`; named `resource_kind` because `kind` is the envelope's |
| `location` | string | no |  |
| `sku` | string | no |  |
| `state` | string | no |  |
| `env` | `prod`, `nonprod`, `unknown` | yes | with the rule that decided it in `env_rule` |
| `env_rule` | string | no |  |
| `tags` | object | no |  |
| `last_modified` | time | no |  |
| `runtime` | object {stack?: string, version?: string, model?: string} | no |  |
| `hostnames` | list of string | no |  |
| `settings` | list of string | no | names only, never values |
| `metrics` | object {source?: string, window_days?: integer, executions_30d?: integer, executions_90d?: integer, last_active?: time or date} | no | `last_active` may be a date |
| `functions` | list of string | no |  |
| `identity` | string | no |  |
| `access` | object {readable: boolean, reason?: text} | no | whether the resource could be read |
| `config` | object | no | non-secret site configuration (v1.1) |
| `service_plan` | string | no | v1.1 |
| `deploy_slots` | list of string | no | v1.1 |

Index columns: `provider`, `account`, `group`, `type`, `name`, `state`, `env`. Indexes: `shard`, `name`, `type`, `account`, `env`.

### 3.13 `account`

A subscription, tenant or organization, and whether it could be read.

Id: `<provider>:<native id>`, for example `azure:0000aaaa`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `provider` | string | yes |  |
| `name` | string | yes |  |
| `account_kind` | string | yes | `subscription`, `tenant`, `ado-org`; named `account_kind` because `kind` is the envelope's |
| `readable` | boolean | yes |  |
| `reason` | text | no |  |
| `last_attempt` | time | no |  |

Index columns: `provider`, `name`, `account_kind`, `readable`. Indexes: `shard`.

### 3.14 `doc`

A document of a repository (plan, spec, decision record, readme, agent instructions, runbook).

Id: `<repo id>:<path>`. Shard: `<repo>/<first hex of sha256(id)>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `repo` | id | yes | a `repo` id |
| `path` | string | yes |  |
| `doc_kind` | `plan`, `spec`, `adr`, `readme`, `agent_instructions`, `runbook`, `register`, `other` | yes |  |
| `title` | text | no |  |
| `headings` | list of text | no |  |
| `size` | integer | no |  |
| `last_modified` | time | no |  |
| `refs` | object {work_items?: list of id, repos?: list of id, resources?: list of id} | no | ids the document names |
| `text` | text | no | full markdown for the kinds the organization policy lists, size-capped |
| `h_content` | string | no | a hash of the content |

Index columns: `repo`, `path`, `doc_kind`, `title`. Indexes: `shard`, `repo`, `path`.

### 3.15 `decision`

A recorded decision.

Id: any non-empty id (the source decides). Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `text` | text | yes |  |
| `status` | `proposed`, `accepted`, `superseded` | yes |  |
| `date` | time | no |  |
| `owner` | person id | no | a person id |
| `source` | id | no | a `doc` or `work_item` id |
| `affects` | list of id | no | ids of any kind |
| `supersedes` | id | no | a decision id |

Index columns: `status`, `date`, `owner`. Indexes: `shard`, `status`.

### 3.16 `edge`

One row per relation, with the evidence for it and how sure it is.

Id: `<type>|<from>|<to>`. Shard: `<type>/<first two hex of sha256(id)>` (one shard per type outgrows the limit once a company has a few hundred thousand commit-to-ticket references).

| Field | Type | Required | Notes |
|---|---|---|---|
| `type` | `relates`, `blocks`, `duplicates`, `parent_of`, `touches`, `implements`, `deployed_as`, `pins`, `owns`, `in_sprint`, `fixed_in`, `decided_by`, `supersedes`, `documents`, `references`, `in`, `attached_to`, `uses`, `mentions`, `declares`, `reads` | yes | `in`, `attached_to`, `uses` are the identity edges of v1.1; `mentions` (doc to repo or resource it names, `inferred`), `declares` and `reads` (repo to setting) |
| `from` | id | yes | an id of any kind |
| `to` | id | yes | an id of any kind |
| `evidence` | list of object {kind: string, ref?: text, weight?: number} | yes | the evidence kinds in use: `declared`, `commit_key`, `pr_link`, `branch_name`, `function_names`, `pipeline_target`, `name_match`, `human`; a source may add its own |
| `confidence` | `declared`, `deterministic`, `inferred` | yes | mutable (v1.1): two independent evidence kinds or a declaration promote one class, lost evidence demotes, each with an entry in `confidence_history` |
| `since` | time | no | when the relation was first observed |
| `until` | time | no | when it was last observed |
| `confidence_history` | list of object {at: time, from?: `declared`, `deterministic`, `inferred`, to: `declared`, `deterministic`, `inferred`, reason?: text, evidence?: list of object {kind: string, ref?: text, weight?: number}, by?: string} | yes | v1.1 |
| `confirmed_by` | person id | no | v1.1 |
| `confirmed_at` | time | no | v1.1 |

Index columns: `type`, `from`, `to`, `confidence`. Indexes: `shard`, `from`, `to`, `type`, `type + from`.

### 3.17 `open_item`

Something unknown, unreachable or in conflict, with the exact access or action it needs.

Id: any non-empty id. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `class` | `access`, `unverified`, `conflict`, `gap`, `limit` | yes |  |
| `text` | text | yes |  |
| `needs` | text | no | the exact access or action |
| `subject` | id | no | the id of the affected row or source |
| `opened` | time | yes |  |
| `owner` | person id | no |  |
| `status` | `open`, `closed` | yes |  |
| `closed_reason` | text | no |  |

Index columns: `class`, `status`, `subject`, `opened`. Indexes: `shard`, `status`, `subject`.

### 3.18 `source_run`

One load of one source: what it fetched, what changed and whether it matched the source's own count.

Id: any non-empty id. Shard: `<source>/<year of started>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `source` | string | yes | the source adapter id |
| `started` | time | yes |  |
| `finished` | time | no |  |
| `tool` | object {name: string, version: string} | no |  |
| `mode` | `full`, `delta` | yes |  |
| `counts` | object {fetched: integer, added: integer, changed: integer, gone: integer} | no |  |
| `reconcile` | object {expected?: integer, actual?: integer, exclusions?: list of any, ok: boolean} | no | the load's row count against the source's own count, after the listed exclusions |
| `errors` | list of text | no |  |

Index columns: `source`, `started`, `mode`. Indexes: `shard`, `source + started`.

### 3.19 `directory`

An identity directory (a tenant that signs people in).

Id: `<system>:<tenant id>`, for example `entra:11111111-aaaa`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `tenant_id` | string | yes |  |
| `name` | string | yes |  |
| `brand` | string | no |  |
| `env` | string | no |  |
| `directory_kind` | `workforce`, `customer` | yes | named `directory_kind` because `kind` is the envelope's |
| `status` | `active`, `retired` | yes | `retired` for a directory that no longer signs anyone in |
| `readable` | boolean | yes | false for one the load could not read |

Index columns: `tenant_id`, `name`, `brand`, `env`, `directory_kind`, `status`. Indexes: `shard`, `tenant_id`.

### 3.20 `app_registration`

An application registration of a directory. Never collected: client secrets, certificates, tokens.

Id: `<system>:<client id>`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `client_id` | string | yes |  |
| `display_name` | string | yes |  |
| `role` | string | no | for example `spa`, `api`, `native`, `help-desk`, `wholesale`, `system` |
| `client_type` | string | no |  |
| `sign_in_audience` | string | no |  |
| `redirect_uris` | list of object {uri: string, host_kind: `front-door`, `custom-domain`, `preview`, `other`} | no | `host_kind` classifies each host |
| `native_auth` | any | no | the native-authentication setting as read |
| `permissions` | list of string | no | consented permissions |
| `service_principal_enabled` | boolean | no |  |
| `assignment_required` | boolean | no |  |
| `created` | time | no |  |
| `retired` | object {at: time, work_item?: id} | no | when and by which work item |
| `checks` | list of object {name: string, method: text, result: text, at: time} | no | the proofs made against it |
| `notes` | list of object {text: text, source?: string} | no | free notes with their source |

Index columns: `client_id`, `display_name`, `role`. Indexes: `shard`, `client_id`.

### 3.21 `user_flow`

A sign-in or sign-up flow of a directory and the registrations attached to it.

Id: `<system>:<native id>`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |
| `type` | string | yes |  |
| `app_registrations` | list of id | yes | `app_registration` ids |

Index columns: `name`, `type`. Indexes: `shard`.

### 3.22 `access_policy`

A conditional-access policy.

Id: `<system>:<native id>`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |
| `state` | string | yes |  |
| `target` | text | yes | the target group or users |

Index columns: `name`, `state`. Indexes: `shard`.

### 3.23 `project`

A tracker project.

Id: `<system>:<project key>`, for example `jira:ACME`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `key` | string | yes | the project key |
| `name` | string | yes |  |
| `lead` | person id | no | a person id |
| `type` | string | no |  |
| `category` | string | no |  |
| `issue_types` | list of string | no |  |

Index columns: `key`, `name`, `lead`. Indexes: `shard`, `key`.

### 3.24 `workflow`

A tracker workflow: its statuses and transitions.

Id: `<system>:<native id>`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |
| `project` | string | no |  |
| `statuses` | list of object {id?: string, name: string, category?: string} | yes | the workflow's statuses |
| `transitions` | list of object {id?: string, name?: string, from: list of string, to: string} | yes | the workflow's transitions |

Index columns: `name`, `project`. Indexes: `shard`.

### 3.25 `field`

An entry of the tracker's field catalog.

Id: `<system>:<native field id>`, for example `jira:customfield_10020`. Shard: `all`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |
| `type` | string | no |  |
| `custom` | boolean | yes | true for a custom field |
| `schema` | object | no | the tracker's own schema object |

Index columns: `name`, `type`, `custom`. Indexes: `shard`, `name`.

### 3.26 `api_operation`

One operation of an API contract (`docs/sources/OPENAPI.md`): an OpenAPI operation, an AsyncAPI send or receive, a protobuf rpc or a GraphQL root field.

Id: `<spec key>#<METHOD> <path>`, for example `local/files:/specs/orders.json#GET /api/orders/{id}`; the spec key is `<repo id or local/specs>:<file path>`. Shard: the spec key and one hex digit of the id.

| Field | Type | Required | Notes |
|---|---|---|---|
| `spec` | string | yes | the spec key |
| `method` | enum GET, PUT, POST, DELETE, PATCH, HEAD, OPTIONS, TRACE, RPC, SEND, RECEIVE, QUERY, MUTATION, SUBSCRIPTION | yes | the first eight are OpenAPI; RPC a protobuf rpc, SEND and RECEIVE an AsyncAPI operation, QUERY, MUTATION and SUBSCRIPTION a GraphQL root field |
| `path` | string | yes | the path template, for example `/api/orders/{id}`; for the other formats the rpc path `/pkg.Service/Method`, the channel address, or `Type.field` |
| `operation_id` | string | no |  |
| `summary` | text | no | the operation's summary or description, cut to 300 characters |
| `tags` | list of string | no | at most 10 |
| `deprecated` | boolean | no |  |
| `spec_title` | string | no | the document's `info.title` |
| `spec_version` | string | no | the document's `info.version` |
| `servers` | list of string | no | the document's server URLs |
| `repo` | id | no | the repository the spec file lies in, when it lies in a configured clone |

Index columns: `spec`, `method`, `path`, `operation_id`, `repo`, `deprecated`. Indexes: `shard`, `spec`, `path`, `operation_id`, `repo`.

### 3.27 `symbol`

One declaration read from a SCIP index file (`docs/sources/SYMBOLS.md`): a type, a method or function, or a term (constant, field, property) of a language the indexer understands. plangraph reads the index; it never runs an indexer.

Id: `<index key>#<symbol>`, for example `acme/orders:index.scip#scip-dotnet nuget Acme.Orders 1.0.0 Acme.Orders/OrderService#`; the index key is `<repo id or local/indexes>:<file path>`. Shard: the index key and two hex digits of the id.

| Field | Type | Required | Notes |
|---|---|---|---|
| `index` | string | yes | the index key |
| `symbol` | string | yes | the SCIP symbol string, as the indexer wrote it |
| `name` | string | no | the last name of the symbol (its display name when the indexer gives one) |
| `symbol_kind` | enum type, method, term | yes | from the descriptor suffix of the symbol string (`#`, `().`, `.`), not from the indexer's `kind` |
| `member` | boolean | no | true when the symbol sits inside a type, a method or a term (kept only with `sources.symbols.members`) |
| `file` | string | no | the path of the document that declares it, relative to the project the indexer read |
| `repo` | id | no | the repository the index file lies in, when it lies in a configured clone |
| `enclosing` | string | no | the enclosing symbol, when the indexer writes one |
| `language` | string | no | the language the indexer names for the document |
| `implements` | list of string | no | what the symbol implements or extends (at most 20): a name such as `System:System/IDisposable#` for a target outside the index, the symbol string for one inside it |
| `documentation` | text | no | the start of the documentation the indexer attached, cut to 300 characters (a cut text ends with a marker) |

Index columns: `index`, `name`, `symbol_kind`, `file`, `repo`, `language`. Indexes: `index`, `name`, `repo`.

### 3.28 `data_object`

A table, view, procedure, function, trigger, type, sequence or synonym of a database project (the `sql` source, docs/sources/SQL.md). What uses it is `uses` edges that point at it: from another object (evidence kinds `sql_read`, `sql_write`, `sql_exec`, `sql_trigger`, `sql_foreign_key`) or from a repository whose code names it (`sql_read`, `sql_write`, `sql_exec`, `ef_mapping`, `name_literal`); the evidence `ref` is the file.

Id: `<database project>#<schema>.<name>` in lower case, where the database project is `<repo id>:<path of the .sqlproj>`, for example `local/shop:db/Shop.sqlproj#dbo.orders`. Index columns: `database`, `name`, `full_name`, `object_kind`, `repo`.

| field | type | required | meaning |
|---|---|---|---|
| `database` | string | yes | the database project |
| `schema` | string | yes | as written |
| `name` | string | yes | as written |
| `full_name` | string | yes | `schema.name` |
| `object_kind` | `table`, `view`, `procedure`, `function`, `trigger`, `type`, `sequence`, `synonym` | yes |  |
| `repo` | id | no | the repository of the project |
| `file` | string | no | the `.sql` file that creates it, relative to the repository |

### 3.29 `deployment`

One record of the deployment history of a cloud app or of one of its deployment slots (`docs/sources/AZURE-SOURCE.md`), or of a GitHub environment (`docs/INTEGRATIONS.md`): when it was deployed, by which tool, and what the record itself says about who and what. Whether a pipeline run explains it is not stored: `trace` works it out from the `pipeline_run` rows when it is asked (`docs/QUERY.md`). A record the service no longer lists is kept and never marked gone; the next load that reads the list sets its `active` to false. A slot swap is a row of this kind too, written from the activity log: its id is `<resource id>@swap-<correlation id>`, its `resource` the slot the swap went into, its `tool` `SlotSwap`.

Id: `<resource id>@<native deployment id>`, for example `azure:0000aaaa/prod-app@5f2c9d0e`. Shard: the provider and account of the resource and two hex digits of the resource id (all records of one app are in one file).

| Field | Type | Required | Notes |
|---|---|---|---|
| `resource` | id | yes | a `resource` id: the app or the slot |
| `at` | time | yes | when the deployment started (when it was received or ended, if the record has no start) |
| `finished` | time | no |  |
| `tool` | string | no | the deployer as the service names it, for example `ZipDeploy`, `OneDeploy`, `VSTS`; `SlotSwap` for a slot swap |
| `author` | person id | no | only when the record names an author; the service writes `N/A` for most records, and then the field is absent. For a slot swap: the user who asked for it (a service principal is not a person: its object id is under `x["azure.caller_id"]`) |
| `state` | string | no | the state the service reports, for example `Succeeded` |
| `active` | boolean | no | true for the deployment that is live, at most one per app or slot; false once the record has left the service's list |
| `commit` | string | no | the commit a pipeline task wrote into the record, lower-case hex |
| `branch` | string | no | without `refs/heads/` |
| `build` | object {system: string, org?: string, project?: string, id: string, number?: string, release?: string} | no | the build a pipeline task wrote into the record: `system` is `azure-devops`, `id` the build id, `release` the id of a classic release |
| `message` | text | no | the message of the record when it is plain text (text that starts with `{` or is a JSON list is not), without what can be a credential or an address: the user info, query and fragment of a URL, e-mail addresses, named secrets and token-like text (long keys, GUIDs and full commit hashes too); then cut to 300 characters |

Index columns: `resource`, `at`, `tool`, `author`, `commit`. Indexes: `shard`, `resource + at`, `commit`.

### 3.30 `pipeline_run`

One finished run (build) of a pipeline. The `pipeline` row keeps the totals and the last 50 runs; these rows keep every run a load saw, so a deployment can be matched to the run that made it long after the run left that list. A run is never marked gone.

Id: `<system>:<native id>`, for example `azure-devops:<org>/<project>/run/2001`. Shard: `<project>/<year-month of finished>-<first hex of sha256(id)>`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `pipeline` | id | yes | a `pipeline` id |
| `project` | string | yes |  |
| `org` | string | no | the organization or owner the run belongs to |
| `build` | string | yes | the native id of the run (the build id), as a deployment record names it |
| `number` | string | no | the run's display number |
| `result` | string | no | the host's result name, for example `succeeded` |
| `started` | time | no |  |
| `finished` | time | yes |  |
| `commit` | string | no | the commit the run built, lower-case hex |
| `branch` | string | no |  |
| `reason` | string | no | what started it, for example `manual`, `individualCI` |
| `requested_for` | person id | no | the person the run was started for |

Index columns: `pipeline`, `org`, `build`, `finished`, `commit`, `result`. Indexes: `shard`, `pipeline + finished`, `build`, `commit`.

### 3.31 `setting`

The name of one setting that a repository declares or reads (`ingest source settings`). The row never holds a value.

Id: `setting:<name>`, for example `setting:Smtp:Host`; `A__B`, as an environment variable writes it, is stored as `A:B`. Names that differ only in case are two rows, each with its spelling; `find`, `trace` and `impact` answer them as one setting when a configuration file, Bicep file, C# or PowerShell code names one of them (.NET and Windows ignore case). Shard: the first hex of sha256(id).

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes |  |

Index columns: `name`. Indexes: `shard`, `name`.

## 4. Fields left out, and why

| Left out | Reason |
|---|---|
| Avatar urls, icon urls, API metadata (`expand`, `schema`, `names`, `operations`, `editmeta`, `renderedFields`, `versionedRepresentations`) | no information about the work, and large |
| Credentials, tokens, connection strings, client secrets, certificates, setting values | never stored; a reader role cannot read them and they add nothing to a map. Setting names are stored |
| Raw rich-text documents (ADF) | converted to markdown; the converter is recorded in `src.conv` |
| Attachment content of images and videos | never mirrored (size, privacy and secrets risk); their metadata and a hash are kept. Text-class attachments are mirrored (`mirror.state`, `mirror.path`, `mirror.bytes` on the attachment record; the adapter decides where the bytes live) |
| Diffs of commits | git already holds them; `commit_ref` holds the header |
| Account ids and email addresses of people | stored only when the organization policy `identity.store_identifiers` is true |

Watchers and voters were left out of the first draft as people noise; v1.1 (change 4) keeps them as lists of person ids.

## 5. Where rows live

`history/<kind>/<shard>.jsonl`, one file per shard. A shard name is derived from the row (section 3 gives each kind's rule), from fields a later change cannot alter, so a row never moves between shards. The rules are chosen so that a refresh rewrites few shards (a ticket's shard is its project and thousand, a commit's is its repository and year) and so that each shard stays small.

- A shard is at most 8 MiB (`MAX_SHARD_BYTES`) and a row at most 4 MiB (`MAX_ROW_BYTES`). The writer refuses the whole call, writing nothing, when a shard would pass the limit; `plangraph check` reports a shard over it as `OVERSIZE`. The largest shard of the acceptance dataset (8,000 work items with 10 KB details, 130,000 commits, 10,000 edges) is 3.0 MB.
- A shard name uses lower-case letters, digits and `._~-`, and `/` between directories. A name made from text that is not already such a word (a project key in capitals, a repository path) is a slug plus `~` and 8 hex of the exact text, so two spellings never share a file, even on a case-insensitive disk, and a Windows device name is never a file name.
- The writer (`writeHistoryRows`) merges by id through the store transaction layer: all shards of a call are written together or none are, under the store lock, and nothing outside `history/` is ever written.

`plangraph check` validates every shard: `BAD_LINE` (not one JSON object per line), `CONFLICT_MARKERS`, `WRONG_KIND` (a row of another kind, or a file that is not `history/<kind>/<shard>.jsonl`), `BAD_SCHEMA` (a row that breaks this document), `UNSORTED_SHARD`, `DUPLICATE_ID`, `BAD_HASH` (`h` is not the hash of the row), `WRONG_SHARD`, `OVERSIZE`, `SYMLINK`, `SECRET_IN_HISTORY` (a row holds a password or key, section 2), and `NOT_CANONICAL` (a warning: bytes that are not the canonical form). `plangraph maintain fmt` rewrites every shard whose rows all parse into canonical form (sorted, canonical lines, LF) and never recomputes a hash; `plangraph maintain compact` does not touch history; `plangraph setup reset` removes it.

### Limits at scale

Measured with `node scripts/history-scale.ts --rows N` (a synthetic history written through `writeHistoryRows` and indexed by the real build: 60 % `commit_ref` over 171 repositories and 24 months, 30 % `work_item` over 7 projects, 10 % `doc`; each step in its own process, so its peak RSS is its own; macOS, Node 26, a local SSD shared with other work, so the times are indicative, not bounds). "Before" is the code before the bounded reads below, "after" is this version.

| Step | 200,000 rows before | after | 1,000,000 rows before | after |
|---|---|---|---|---|
| Shards, bytes | 34,899, 128 MB | | 35,869, 643 MB | |
| First write of every row | 30 min | | 23 min | |
| Full index build | 7.4 s, 269 MB | 7.0 s, 243 MB | 30 s, 227 MB | 34 s, 214 MB |
| Build with nothing changed | 0.3 s | 0.3 s | 0.3 s | 0.4 s |
| Every row written again unchanged (no file written) | 11 s, 332 MB | 11 s | 30 s, 450 MB | 31 s |
| `readHistory` of the three kinds | 12 s, 323 MB | 12 s | 43 s, 787 MB | 44 s |
| `scanHistory` of the three kinds | | 8 s, 172 MB | | 11 s, 204 MB |
| Coverage counts of an ingest run (every kind) | 14 s, 252 MB | 1.0 s, 219 MB | 15 s, 556 MB | 6.0 s, 185 MB |
| One git unit in the sink (put its commits and docs unchanged, list its ids, mark the missing gone) | 14.5 s, 302 MB | 0.31 s, 241 MB | 50 s, 776 MB | 0.36 s, 284 MB |
| All 171 units | about 41 min (extrapolated) | 53 s | about 2.4 h (extrapolated) | 61 s |
| `markGone` of 10 ids through the sink | 3.7 to 11 s | 0.95 s | 12 s | 0.79 s |
| Build after those 10 shards changed | 0.5 s | 0.5 s | 0.6 s | 0.6 s |
| Build after one ticket node changed | 3.6 s | 2.9 s | 22 s | 21 s |

The first write is dominated by creating about 36,000 files: creating one file took 25 to 55 ms on the measuring machine (a bare write-and-rename loop, with or without fsync), so it is the file system's number more than plangraph's.

What is bounded, and how:

- The ingest path never holds a kind in memory. The sink reads the stored rows of its own ids, and only for the kinds that merge (`repo`, `person`) or keep an edge's history; `existingIds` reads the ids under one prefix; the run counts live rows per source; the rename pass streams each kind and keeps only the rows it changes. `lib/history/lookup.ts` answers from the index for a shard the index holds exactly as it is on disk (the same size, mtime, inode and ctime that `source_file` recorded, and older than the index by more than the racy window, the rule an incremental build uses), and streams every other shard one at a time with the same validation and refusals as `readHistory`. Without an index every shard is streamed: memory stays at one shard (at most 8 MiB) plus the answer, time grows with the kind. `test/history-lookup.test.ts` runs both paths on the same data and compares them with a whole-kind read.
- A write rewrites only the shards whose bytes change: a load of unchanged rows writes no file (the run above wrote none), and `markGone` reads and rewrites only the shards that hold the ids (from the index when it holds them unchanged; without an index it still reads every shard of the kind to find them, and writes only the holders).
- `readHistory` still loads a whole kind. It is used for `open_item` (one shard) and `source_run` (one row per source and run), and by tests; the ingest path does not use it for any other kind.

Where JSONL stops being the right shape:

- A changed row rewrites its whole shard: a `work_item` shard holds 1,000 tickets (717 KB here), so one changed ticket writes 717 KB, and a refresh that changes one row in each of N shards writes N whole files. The cap is 8 MiB per shard (`MAX_SHARD_BYTES`).
- The number of files: every lookup lists and stats the shards of its kind (33,000 `commit_ref` shards here, part of the 0.36 s per unit), and every build stats every source file (the 0.3 s of a build with nothing changed). A first load creates every file.
- Without the index, a lookup streams the kind: about 90,000 rows a second here (`scanHistory`, 1,000,000 rows in 11 s).
- A change to a plan source (a node, a schedule, a run file) rebuilds the index into a new file and copies every unchanged table, the history tables too: 22 s at 1,000,000 rows. Patching the plan tables in place, as a change confined to history shards already is, would remove that copy; it is not done yet.

The rule for moving a kind to append segments (a base file per shard plus small appended files of changed rows, merged by id when read and compacted when they outgrow the base): move a kind when, measured with the script on the organization's own shape, a typical refresh writes more than 10 times the bytes of the rows it changes, or the kind passes 100,000 shard files, or its shards routinely pass half of `MAX_SHARD_BYTES`. Append segments change the files on disk, so they need a format version (`docs/FORMAT.md` section 6) and a migration; no kind needs them at the sizes measured above.

## 6. In the index

The SQLite index holds one table per kind, `h_<kind>`, built by streaming each shard line by line into prepared statements in one transaction (never the whole file in memory, no row limit). A table has `id` (primary key), `shard` (the file a row came from), `gone`, `seen`, the kind's index columns (section 3 lists them; a boolean is 0 or 1), and `json` (the whole row as the shard holds it). The registry also declares the indexes, for example `work_item` by `key`, `project`, `status`, `assignee`, `parent`, `updated`; `edge` by `from`, `to`, `type`; `commit_ref` by `repo` and `date`, by `sha`; `resource` by `name` and `type`; `repo` by `name`.

The index records the hash of every shard (`source_file`), so a build reloads only the shards that are new or changed and drops the rows of a shard that is gone; when only history changed it patches the index in place. The history tables are advisory data like `module` and `identity`: the solver never reads them and the content digest leaves them out (a digest over 200,000 rows on every open is what it must not be), so the per-file shard hashes are what keep the tables honest, and a history row edited inside `plangraph.sqlite` by hand is not detected (the index is derived and git-ignored: delete it and run `plangraph maintain build`).

## 7. Versioning

A schema change is additive within `v` 1: a new optional field, a new kind, a new edge type. A breaking change bumps `v` and rewrites the shards in one reviewed commit. Format 4 is the only format plangraph 3.0 reads or writes (`docs/FORMAT.md`, `docs/STABILITY.md`); data written by 3.x opens with later 3.x.

## 8. What v1.1 added

Everything below is a field, a kind or a policy added to the draft; nothing was removed or renamed except where section 2 says so.

| # | Area | Change | Where |
|---|---|---|---|
| 1 | Link confidence | `edge.confidence` is mutable; `confidence_history[]`, `confirmed_by`, `confirmed_at`; automatic promotion and demotion with a history entry | `edge` |
| 2 | Secrets | removed before a row is stored, by rule; `check` fails on a row that holds one | section 2 |
| 3 | Credentials and setting values | not collected; setting names only | section 4 |
| 4 | `work_item` | `watchers[]`, `voters[]`, `derived` | `work_item` |
| 5 | Attachments | `class`, `inline_refs[]`, `mirror`; images and videos never mirrored, text mirrored | `work_item_detail` |
| 6 | Inline images | the markdown token `![media:<attachment id>]` and `media_refs[]` | `work_item_detail` |
| 7 | `commit_ref` | every commit header, with `files_changed`, `insertions`, `deletions`, `work_items[]` | `commit_ref` |
| 8 | `repo` | `tags[]`, `commits_by_year`, `top_level_dirs[]`, `readme_text`, `submodules[]` | `repo` |
| 9 | `pull_request` | `threads[]`, `commit_shas[]`, `files_changed`, `merge_commit` | `pull_request` |
| 10 | `pipeline` | `definition` (YAML text), `recent_runs[]` | `pipeline` |
| 11 | `resource` | `config`, `service_plan`, `deploy_slots[]` | `resource` |
| 12 | New kinds | `project`, `workflow`, `field` | section 3 |
| 13 | `person` | the identity map; bots are rows with `bot: true` | `person` |
| 14 | Identity directories | `directory`, `app_registration`, `user_flow`, `access_policy`; `directory.status` and `readable`; `app_registration.checks[]`, `notes[]`, `retired`, `redirect_uris[]` with `host_kind`; the edges `in`, `attached_to` and `uses` | section 3 |
| 16 | Deployments | new kinds `deployment` (one record of an app's deployment history) and `pipeline_run` (one finished run of a pipeline) | section 3 |
| 15 | Policies | organization configuration, not schema: sources and tenants, project allowlist, `identity.store_identifiers`, `security.max_level`, `attachments.mirror`, `docs.store_text`, redaction patterns, resource environment rules, shard sizes. Every default is the most private choice | not enforced by the history core |

What this implementation decided where the schema left room: ids of `edge` (`<type>|<from>|<to>`), `commit_ref` (`<repo>@<sha>`), `pull_request` (`<repo>#<number>`) and `doc` (`<repo>:<path>`) are computed from fields, so the same fact is always the same row; `person` ids carry the `person:` prefix that every reference uses; `pipeline.runs` is a list with one entry per window; the three `kind` fields were renamed (section 2); and the shapes of `workflow.statuses`, `workflow.transitions`, `repo.submodules`, `pull_request.threads` and `pipeline.recent_runs` are the minimum their adapters need and may gain optional fields.
