# Graph data layout (format 5)

The plan is a directory of small text files in the repository (`.plangraph/` by default, or the `dir` of `.plangraphrc`). The text files are the source of truth. The SQLite index, the observation cache and the solver input are derived, git-ignored and rebuilt by `plangraph maintain build`. Implemented in `lib/store2/`, `lib/planstore.ts` (the one door every read and write goes through), `lib/store.ts` (format stamp, canonical text of a row, locks) and `src/db.ts` (index).

## 1. Directory tree

```
.plangraph/
  format.json                   {"format_version":5,"min_reader":5,"storage":"entity","history":1,"written_by":"3.1.5"}
  config.json                   constraints (caps, stage order, ...); one file, not an entity
  meta.jsonl                    key/value rows; the one plan file that stays a single JSONL file
  nodes/<kind>/<h2>/<slug>~<h12>.pg      one file per node: ticket, person, sprint, epic, repo, openitem, ext
  events/<yyyy-mm>/<actor>.<bh8>.<dd>.jsonl   append-only task events, one writer per file
  runs/<kind>/<yyyy-mm>/<h8>.jsonl      sealed audit output: evidence, findings, learnings
  runs/scope/<yyyy-mm>/<bh8>.jsonl      daily scope snapshots, one file per branch and month (section 5)
  schedules/<version>.jsonl     immutable schedule versions
  schedules/CURRENT             one line: the current version name
  history/<kind>/<shard>.jsonl  the history tier (format 4, section 15): sorted JSON Lines, committed
  spec/modules.jsonl            the modules of each spec document (section 16), committed
  spec/decisions.jsonl          accepted, rejected and waived requirement links (section 16), committed
  .gitignore                    cache/  plangraph.sqlite*  .txn/
  cache/                        git-ignored: observations, solver-input/
  plangraph.sqlite              git-ignored: the index (and its journal files)
  .txn/                         git-ignored: staging of an interrupted write
```

`init` writes `format.json`, `config.json`, the ignore lines and no `.gitattributes`. No merge driver exists and none is needed (section 9).

## 2. Node files (`.pg`)

Path: `nodes/<kind>/<h2>/<slug>~<h12>.pg`. `h12` is the first 12 hex of the sha256 of the exact id, `h2` its first two characters (256 directories), `slug` the id lower-cased with every character outside `[a-z0-9._-]` replaced by `_`, at most 60 characters. Two ids that differ only in case get different names, so a case-insensitive file system cannot merge them. The slug is for people; it is never parsed back.

Content: line 1 is `id <json string>`; then one line per field, `<name> <json value>`, sorted by name. A collection field (`links`, `xrefs`, `acceptance`, `members`, `owns`, `affects`, `capacity`) repeats its name once per element, elements sorted by their canonical JSON. Rules, all checked by `plangraph check`:

- LF line ends, one trailing newline, no blank line, no comma or brace at a line end, each line at most 8 KiB, no NUL.
- Field names match `[A-Za-z_][A-Za-z0-9_-]*` and are never `__proto__`. A name outside that grammar is refused when written.
- Values are canonical JSON: object keys sorted at every level, no spaces, `1.0` written `1`.
- Unknown fields are kept and sorted with the rest, never interpreted. A newer tool's field survives an older tool's edit.
- Reserved fields: `schema_version`, `src`, `fp`, `derivation` (`extracted`, `inferred`, `human`), `valid_to`, `superseded_by`, `links` (`{rel, to, attrs?, until?}`), `xrefs` (`{sys, xid, src?, seen?, note?}`).
- A node file is at most 256 KiB.
- Idempotent: formatting a parsed file gives the same bytes. `plangraph maintain fmt` rewrites every non-canonical file; a hand edit is allowed and checked.

### Where each kind lives

| kind (old file) | home |
|---|---|
| ticket (`tickets`) | `nodes/ticket/`: only tickets that are in the plan (scheduled, or named by a link, a plan or an open item). Jira history for every other issue stays in `cache/` observations and is never committed |
| edge (`edges`) | `links` lines with `rel` `needs` on the consumer ticket: `links {"rel":"needs","to":"<producer>","attrs":{"kind":"...","note":"..."}}` |
| ref (`refs`) | fields `plans`, `files`, `fp_files`, `jira_updated`, `audited_at` as plain fields on the ticket node (a ref column named like a ticket field is a schema error at write time; any other ref column is refused); a ref keyed `sp:<slug>` (a plan epic) lives on `nodes/epic/` |
| person, sprint, epic, repo | `nodes/person/`, `nodes/sprint/`, `nodes/epic/`, `nodes/repo/` |
| requirement, decision, team | `nodes/requirement/`, `nodes/decision/`, `nodes/team/` (canonical text names `requirements`, `decisions`, `teams`) |
| capacity | repeated `capacity {"sprint":3,"sp":5,"review_h":2}` lines on the person |
| link, xref | `links` and `xrefs` lines of the source node; a source type with no node directory (plantask, plan, doc, openitem, `x-*`) lives in `nodes/ext/` keyed by its `pg:` URI |
| open item (`open-items`) | `nodes/openitem/`, id `<key>|<kind>`; closing is an edit of the `status` field |
| schedule | `schedules/<version>.jsonl` plus `schedules/CURRENT` |
| evidence, findings, learnings | sealed run files under `runs/` |
| meta, config, format | `meta.jsonl`, `config.json`, `format.json`: single files |

Every column of every old row is kept. The old file names survive only as names of a kind's canonical text in messages (`tickets.jsonl:3: "sp" must not be negative`), in the index sources and in the solver input.

### Volatile fields

`jira_status`, `jira_updated` and `audited_at` change often and belong to the tracker. They are written only by explicit commands (`record fingerprints` writes `audited_at` and `jira_updated`; a later release adds the tracker fetch), never by `maintain card` or a hook. `ingest jira import` and `maintain units` write no graph data: `ingest jira import --out` writes a snapshot file you name, and `maintain units` writes its units directory, so no tracker history ever becomes a committed node.

### Fields of the existing kinds

Defaults for missing optional fields are applied on read, never written. A numeric string for `sp` or `sprint` (`"5"`) is rejected by the validators; use a JSON number. A schedule `sprint` is a whole number; a ticket `sp` is not negative and may be fractional.

- ticket: `key`, `summary`, `epic`, `sp`, `jira_status`, `owner`, `sprint`, `verdict`, `verdict_source`, `first_verdict`, `impl_status` (`todo`, `in_progress`, `done`, `blocked`; implementation progress taken only from a superpowers ledger, never from checkboxes, and a different thing from `jira_status`).
- Keys `sp:<plan-slug>` (one epic per plan) and `sp:<plan-slug>/<task-id>` are superpowers tasks. Jira keys never contain `:`. An `sp:` ticket is placed only when someone assigns it; `plangraph check --independent` does not report `UNPLACED` for one without a placement.
- Edge kinds: `plan_need` (default), `sp_needs` (a superpowers task needs another), any other word you use.
- Finding kinds: free words; the ingest uses `sp_constraint`, `sp_review_focus`, `sp_ruling`, `sp_parked`, `sp_deferred`.
- people: `id`, `name`, `active`. sprints: `n` (a whole number, 0 and negatives allowed), `name`, `start`, `end` (`YYYY-MM-DD`, `start <= end`), `state`. epics: `id`, `name`. repos: `id`, `name`, `role` (`service lib app infra docs monorepo`), `langs`, `pm`, `runtime`, `frameworks`, `cmds` (`{build,test,lint}`: script names, never bodies), `entry`, `deploy`, `owners`, `paths` (`[{glob, sub}]`), `src` (`scan manual catalog`), `fp`, `scanned_at`, `scanner`.
- capacity: `sprint`, `sp` (non-negative) required; `review_h` (non-negative, carried and never read).
- requirement: `text`, `kind` (`ears gherkin free`), `status` (`proposed accepted dropped`), `source` (a repo-relative path with an optional `#anchor`, or an external reference `<sys>:<xid>` such as `confluence:12345`; never a URL, `..` or an absolute path: `BAD_SCHEMA`), repeated `acceptance` lines, `priority`. decision: `title`, `status` (`proposed accepted deprecated superseded rejected`), `date` (`YYYY-MM-DD`), repeated `affects` lines (repo paths or globs), `source`, `derivation`. team: `name`, repeated `members` and `owns` lines. Ids are local (`R-<hex>`, `D-<hex>`, `TEAM-<hex>`).

A requirement may carry `ref`, the id its criterion has in the source document (for example `AC-1`): an optional string of 1 to 64 characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`, else `BAD_SCHEMA` (the node check and the `requirements.jsonl` check agree). `ref` is additive: `schema_version` is not bumped, a node without it stays valid, and a reader that does not know it keeps it, like any unknown field.
A requirement read by `plangraph spec ingest` (section 16) may also carry `module` (empty, or a spec module id `smod:<doc>.<slug>...`), `stage`, `line` (a positive whole number), `strength` (`mandatory optional informational`), `form`, `lead`, `fields` (a list of at most 50 strings), `doc` (the profile id) and `fp` (the first 16 hex digits of the SHA-256 of the folded text). All are optional strings or numbers; a wrong type is `BAD_SCHEMA`. They are additive like `ref`: no `schema_version` bump, a node without them stays valid, and a reader that does not know them keeps them. Such a node has `source` `spec:<doc id>` (an external reference, so `ingest requirements` never takes it for a path it owns).

- Open grammars: node types are `ticket person sprint epic plantask openitem plan doc repo requirement decision team` plus `x-<sys>.<kind>`; hand-authored relations are `relates_to`, `depends_on`, `touches`, `satisfies` (ticket to requirement; trace), `affects`, `supersedes`, `member_of`, `alias_of` (information only), plus `x-<sys>/<rel>`; none of the new relations is read by a blocker, capacity, solver or verify rule, so an existing plan gives the same verdicts; derived relations (`needs assigned_to scheduled_in belongs_to implements held_by part_of specified_by tracked_by owned_by`) come from the plan and are refused as hand-authored links (`LINK_DERIVED_REL`). A sprint is written `S<n>`, an open item `<key>|<kind>`, a plan task `<plan>#<task>`. Ids are at most 200 characters with no control, bidirectional or line-break character.
- xrefs: `sys` is `<name>`, `<name>:<alias>` or `<name>:<owner>/<repo>`; `xid` is `[A-Za-z0-9._:/#@ -]{1,200}` with no `..`, no URL and nothing shaped like an email address. No URL, host, account id or email is committed.

## 3. Batch files

- Events: `events/<yyyy-mm>/<actor>.<bh8>.<dd>.jsonl`, where `bh8` is the first 8 hex of the sha256 of the branch name at write time and `dd` the day. One writer per file, so two branches never append to one file. A line is one JSON object with `at`, `seq`, `task`, `to`, `by`, and `force: true` when a flow command was run with `--force`. `at` is exactly `yyyy-mm-ddThh:mm:ssZ`; a row with any other `at` is not an event and `check` reports it. `at` is the maximum of the wall clock (to the second) and the latest `at` already read that is at most 24 hours ahead of the wall clock, with a per-file `seq`, so a clone with a fast clock cannot outrank events it has seen, and one wrong clock cannot pin every later event to its month. In a file named for an actor, `by` is that actor: a row by someone else is not an event. A task held by one actor (`claimed`, `in_progress`, `in_review`) is not moved by another actor unless the event carries `force`. Readers sort by `(at, seq, actor, bh8)` and drop exact duplicates.
- Runs: `runs/<kind>/<yyyy-mm>/<h8>.jsonl`, `h8` the content hash, lines sorted. Identical runs are one file. Two kinds are keyed by branch instead of content: `runs/fingerprints/` (section 11) and `runs/scope/` (section 5).
- Schedules: `schedules/<version>.jsonl` with `version = v<n>-<h8 of content>`, immutable. `schedules/CURRENT` holds one version name; two branches that both change it conflict there, on purpose.
- `plangraph maintain compact` merges sealed months into one content-hashed file per month and kind. It refuses unless `CI=true` or `--ci`, so two clones cannot race; events later than a compacted month land in a fresh file.
- Every line of a batch file is one JSON object of at most 1 MiB.

## 4. Violation codes (`plangraph check`)

`check` prints one line per violation, `error: CODE path:line: fix`, and exits 1 on any error. `NOT_CANONICAL` and `UNSORTED_BATCH` are warnings. Readers never throw on a damaged file: they skip it, and the card prints `store: N problem files (run plangraph check)`.

| code | meaning |
|---|---|
| `ID_MISMATCH` | the file name's hash differs from the id inside, or the file is in the wrong directory |
| `DUPLICATE_ID` | two files hold one id |
| `CASE_COLLISION` | two names are equal ignoring case |
| `NOT_CANONICAL` | the bytes differ from the canonical form: run `plangraph maintain fmt` |
| `DANGLING_LINK` | a link names a node that does not exist |
| `BAD_SCHEMA` | a reserved field has a wrong shape (`derivation`, `status`, `links`, `xrefs`, ...) |
| `CONFLICT_MARKERS` | `<<<<<<<`, `=======` or `>>>>>>>` in the file: run `plangraph maintain resolve` |
| `BAD_LINE` | a line that is not `<name> <json>` (node) or not one JSON object (batch), a NUL, or a line over its limit |
| `UNSORTED_BATCH` | lines out of order in an event or run file |
| `SYMLINK` | the file is a symlink: never read, never followed |
| `OVERSIZE` | a node file over 256 KiB, or a history shard over 8 MiB |
| `MISSING_CURRENT` | `schedules/CURRENT` absent or naming a version that does not exist |

Backstage names are a mapping for catalog import and export, not extra relations:

| plangraph relation | Backstage relation |
|---|---|
| `member_of` | `memberOf` |
| `part_of` | `partOf` |
| `owned_by` | `ownedBy` |
| `depends_on` | `dependsOn` |

A `satisfies` link to a requirement that does not exist is `DANGLING_LINK` (node check) and `LINK_MISSING_NODE` (graph check).

Graph rules checked on the plan (`LINK_MISSING_NODE`, `UNDATED_SPRINT`, `XREF_BAD_ID`, ...) are printed by `check` and `maintain build`.

## 5. Cache and index (derived, git-ignored)

- `cache/<sys>.jsonl`: observations from `plangraph ingest saved` (generic, jira, sp, github), mode 0600. Row: `sys`, `xid`, `type`, `fields` (at most 40 scalars), `links` (extension relations only), `fp`, `seen`. Advisory: never read as graph data (`ingest fetch` writes them too; it never adds a ticket, and writing `jira_status` on the tickets it matches is planned, not built: see Volatile fields in section 2). `plangraph check --drift` joins observations to the plan (by ticket key, or by a ticket xref; a bare `jira` xref, which a plan's `**Ticket:**` line writes, matches the observations of every `jira:<alias>`, so in a repository with two Jira sites that share a key, drift reads whichever site's observation disagrees, and `XREF_ORPHAN` can be wrong when only the other site was fetched) and prints drift (`DRIFT_ASSIGNEE`, `DRIFT_SPRINT`, `DRIFT_DONE`, `DRIFT_LINK`, `XREF_STALE`, `XREF_ORPHAN`) with a tracker push list, then one coverage line per fetched `jira:<alias>` (fetched, linked to a plan ticket, fetched only, plan xrefs not fetched, plan tasks with no Jira key; the tracker statuses fenced; `--json` `coverage`). `plangraph ticket KEY` names a key that is fetched but linked to no plan task.
- `cache/solver-input/`: v1-shaped canonical JSONL (`tickets`, `edges`, `schedule` of the current version, `open-items`, `sprints`) and a copy of `config.json`, written by `plangraph maintain build` and `export`, mode 0600. `bin/plangraph-solve --jsonl-dir <plan dir>` reads it (docs/SOLVER.md). The bytes depend only on the plan's rows, so the same logical plan gives the same solver input digest.
- `modules.jsonl` (in the graph directory, committed): one product module per line (`id` like `mod:apps-web`, `name`, `paths`, `owners`, `source`). `plangraph ingest modules` writes it; a line the owner edited is kept on every later run.
- `cache/spec-proposals.jsonl`: the ranked candidates of `plangraph spec propose`, mode 0600, one row per (requirement, ticket): `req`, `ticket`, `rank`, `score`, `conf` (`high medium low`), `signals`, `ambiguous`, `fp_req`, `fp_ticket`. Advisory and regenerated freely: a decision is never read from it, and a row whose `fp_req` no longer matches the requirement is ignored by `spec accept --from-proposals`.
- `cache/module-links.jsonl`: one row per ticket (`key`, `module`, `conf` high, medium, low or unknown, `why`), derived by `ingest modules`, sorted by key.
- `runs/scope/<yyyy-mm>/<bh8>.jsonl` (committed, NOT derived: it moved here from `cache/scope.jsonl`): one row per day of `plangraph ingest fetch` (`at` `YYYY-MM-DD`, `open_pts`, `done_pts`, `total_pts`, `open_n`, `done_n`, `unsized_n`, `src`). A snapshot of the tracker as it was that day cannot be fetched again, so it is plan data: `bh8` is the branch hash as in `events/` and `runs/fingerprints/`, so two branches never write one file; lines are canonical JSON, sorted by `at`; a reader merges every file and the later file name wins for one day. `status --changes`, `forecast`, the burn-up and `scope-changes.md` read it. A leftover `cache/scope.jsonl` (written by a tool before this move) is still read, and the next snapshot moves its rows into `runs/scope/` and removes it in the same transaction. `maintain compact` merges sealed months like any run kind. It is not an index source.
- `plangraph.sqlite` and its `-journal`, `-wal`, `-shm` files: the index. Built incrementally per source file: each file's `(size, mtime, ino, ctime)` is compared with the `source_file` table, only files that differ are re-hashed, a table built from a changed or deleted file is rebuilt (up to 1,000 changed node files are applied as row patches instead), advisory tables are rebuilt only when one of their own sources changed, and it works in and out of git. A node written through a command updates its own rows and the content stamp in the same command, so the next read neither refuses nor rebuilds; when the stamp was already stale before the write, the next build is a full one (`test/index-stays-fresh.test.ts`). Open items are read from the store, not the index, and are not in the source fingerprint. Builds never overlap: the whole build runs under `.txn/index-build.lock` (the lock of `lib/store.ts`, with dead-owner takeover), so a second builder waits for the first and builds on top of its result; on Windows, where a file another process holds open cannot be replaced, the final rename is retried for about ten seconds and a hold that outlasts it is reported as `could not replace the index: another process holds plangraph.sqlite open` with the old index intact. A build with nothing changed still stats every source file (0.3 s for 36,000 history shards, `docs/HISTORY.md` section 5); a per-directory (mtime, size) fingerprint that skipped that walk is not used, because it is not safe: a directory's mtime changes when an entry is added, removed or renamed in it, not when a file in it is rewritten in place (an editor that saves in place, `>>`, `cp` over an existing file, `rsync --inplace`), and a file's own ctime is what catches an edit that keeps its size and restores its mtime (`test/index-incremental.test.ts`, the m3 cases).
- Advisory index tables, never read by the solver and not in its content digest (listed in `ADVISORY_TABLES` in `src/db.ts` and `bin/plangraph-solve`, kept equal by `test/solver-contract.test.ts`): `source_file`; `requirement`, `decision`, `team` (the node kinds); `module` (from `cache/git.jsonl`, rows of `ingest git`, checked by its own validator; the file is not an observation cache); `identity` (from `cache/identities.json`). They are rebuilt on every build that changes any source. The index file is mode 0600 because it embeds identity refs.
- The index carries a stamp in its SQLite header (`PRAGMA application_id` and `PRAGMA user_version`), written by every build (`src/db.ts`: `INDEX_APPLICATION_ID` and `INDEX_SCHEMA_VERSION`, the one place the schema number lives). `application_id` is the constant `0x504C4752` (`PLGR`, 1347963730), fixed for ever. `user_version` is the index schema number, 1 today; it is raised by hand whenever a table, column or view of the index changes. On open, an index of this tool whose `user_version` differs, or whose `application_id` is 0 (built before the stamp), is refused with `STALE` (exit 4) and `run plangraph maintain build`: the index is derived data and is rebuilt, never migrated. This check comes in addition to the source fingerprint, the schema check and the content digest, which are unchanged. A SQLite file that is not an index of this tool keeps its earlier refusal.
- `.txn/`: the staging area of a multi-file write. An interrupted write is rolled forward or back by the next command that writes; a command that only reads leaves `.txn/` as it found it (`recoverTxn` is called from `withTxn` only).

## 6. `format.json`

`{"format_version":N,"min_reader":M,"storage":"entity","history":1,"written_by":"X.Y.Z"}`. `written_by` is the plangraph version that wrote the file (init, takeover, migration): an older plangraph that meets a newer graph prints it in one line. This tool writes `FORMAT_VERSION = 5` and reads format 5 only (format 5: the shard layout of 3.1, see below; format 2: entity files; format 3: the audit stamps of section 11 live in `runs/fingerprints/` and not in the nodes; format 4: the history tier of section 15, whose schema major version the `history` marker names). Format 5 exists because 3.1.0 changed where history rows are sharded (`work_item_detail`, `commit_ref`, `edge`, and the new `api_operation` and `symbol` kinds) without raising the format, so plangraph 3.0 read a 3.1 graph and reported `WRONG_SHARD` and a foreign index; a graph in format 5 makes every older plangraph refuse it with its own `TOO_NEW` line. A directory of format 3 or 4 is migrated in place (the 3 to 4 and 4 to 5 steps rewrite no file: the earlier files are valid, and the new `format.json` carries the markers); a directory of format 1 or 2 is refused (`TOO_OLD`) with a message that ends "rebuild it from its sources with plangraph setup takeover". Unknown fields are ignored and preserved.

Migration. Derived data (the index, `cache/`, the solver input) is rebuilt; source-of-truth data (nodes, events, runs, schedules, history, `config.json`, `meta.jsonl`, `modules.jsonl`) is migrated. `plangraph maintain migrate [--dry-run] [--to N] [--backup DIR]` applies the ordered steps `N -> N+1` of `lib/migrate/steps.ts` (one module; each step is a pure, idempotent function of one file's text and never deletes a file). The registry holds two steps, 3 to 4 (`history-tier`) and 4 to 5 (`shard-layout`), which rewrite no file; on a current graph the command says so and writes nothing. When a later release raises `FORMAT_VERSION`, it adds the step in the same release. Every command except `maintain migrate`, the hooks and the commands that skip the format guard runs the migration itself when it meets an older graph inside that range (`lib/migrate/auto.ts`): one line on stderr says so, and the restore point is a copy of the changed files and `format.json` in the temporary directory (`plangraph-restore-points`), so no commit is made in the owner's repository. `plangraph setup takeover` does the same and never wipes a graph it can migrate. The command refuses a graph newer than the tool (`TOO_NEW`) and a graph older than the oldest format the registry reaches, with a message that points to `plangraph setup takeover`. `--dry-run` lists the steps and the files each would rewrite and writes nothing. A real run, under the store lock: computes every new file in memory (a step that throws writes nothing; at most 512 MiB of rewritten text per run, else refused), makes the backup, stages every rewrite and the new `format.json` as one transaction (temp files, a `.txn` journal, atomic renames, rolled forward or back by the next writer, section 8), then rebuilds the index. The backup is a restore-point commit (`git commit --allow-empty`, hooks off) in the graph's repository when the graph is in git and everything under the graph directory is committed and nothing else is staged; otherwise the command refuses and tells the owner to commit or to pass `--backup DIR`, which copies the files that change, and `format.json`, into a directory that is empty or new and outside the graph. A second run finds the format current and changes nothing.

`checkFormat(dir, {version}, {mode})` rules:

- A directory whose `format.json` says a newer format than the tool writes is refused everywhere (exit 2): `data format N ... is newer than this tool supports` in the older tool, and in this one `this plangraph (X) is older than the graph (written by Y): update the plugin` (or, when the graph names no writer, `this plangraph (X) reads data format N and the graph is format M (needs reader >= K): update the plugin`). `plangraph setup doctor` prints the same line. An empty directory with no stamp is accepted (a fresh start).
- A directory older than the tool that the registry cannot reach (format 1 or 2) is a hard error `TOO_OLD`, in either mode: `data format N is older than the format 5 this plangraph reads; this plangraph cannot migrate it: rebuild it from its sources with plangraph setup takeover (...)`. A format 3 or 4 directory is migrated by the first command that meets it; where that does not run (a hook, a command with no format guard) the message is `run plangraph maintain migrate (it keeps every file)`. A directory with no `format.json` is a fresh start.
- A directory newer than the tool is a hard error `TOO_NEW` (`update the plugin`). In `mode:'read'` it is allowed when `min_reader <= tool version` (additive changes only); writing to a newer directory is never allowed.


## 7. Locks (`withLock`)

The store lock file is created exclusively and holds `{pid, token}`. A lock is stolen only when its owner pid is dead (`process.kill(pid, 0)` fails with `ESRCH`; `EPERM` means alive) AND the file is older than `staleMs` (default 30 s); content that does not parse counts as stale by age alone. Release removes the file only if the token is still the caller's.

- The lock path is examined only with `lstat` and `O_NOFOLLOW`: a symlink there (dangling or not) is an error, never followed.
- Stealing is serialized by a short-lived guard file `<lock>.steal` and done as a rename to `<lock>.stale-<pid>-<hex>`, a re-read that must still describe the dead owner, and only then a remove. A live owner's file moved by mistake is put back with a no-clobber link and never deleted by this code.
- Known limit, recycled pids: liveness is `kill(pid, 0)`. If a dead owner's pid has been reused by an unrelated live process, the lock is never stolen and callers see `locked` until someone removes the lock file by hand.
- After a writer is killed with SIGKILL its lock file stays; the next writer retries every 20 ms up to 1,500 times (30 s) and takes the lock over once the file is older than `staleMs` (30 s) and its pid is dead. A kill -9 can therefore cost the next writer most of 30 s; nothing is lost.

## 8. Reading and writing rules

- Writes go through validating commands and a staged transaction (`withTxn`): files are staged under `.txn/`, journaled, then renamed into place. Two agents in one clone serialize on the store lock.
- A target that is a symlink, or a directory that leaves the repository, is refused with exit 4 and `nothing was written`; every target is checked before the first write.
- Reading: error messages name the file by base name only, never a path. More than 1000 bad lines stops the scan (`... and at least 990 more`).
- Canonical text of a row (what `readText` gives and the solver input holds): one JSON object per line, `\n`, trailing newline, no spaces, records sorted by primary key with plain `<` (so `T-10` sorts before `T-2`), per-kind fixed key order, unknown fields appended sorted, set fields (`refs.plans`) sorted and de-duplicated. `canon(parse(canon(x))) === canon(x)`. Serialization is manual, so a `__proto__` field cannot pollute anything.

## 9. Merge behavior, stated honestly, and `maintain resolve`

Stock git does every merge: no driver, no attribute, so the GitHub and GitLab merge buttons, CI merge queues, fresh clones and agent sandboxes behave the same as a terminal.

- Two branches editing different nodes touch different files: clean.
- Two branches editing non-adjacent fields of one node: clean. Editing adjacent fields (adjacent lines), or inserting two links at the same sorted position: a text conflict in that one file. Two branches creating the same id: an add/add conflict, which is the right signal.
- Two branches changing `schedules/CURRENT` conflict there by design.
- Events from two branches land in different files (different `bh8`) and merge clean.
- A conflict never takes the tool down: the file is skipped (`CONFLICT_MARKERS`), the other files load, and `check` and the card say so.
- `plangraph maintain resolve` finds files with conflict markers. When every conflicting hunk consists only of lines of collection fields it resolves by union and sorts; a hunk that touches a scalar field is left in place and reported with the file and field, for a person to settle. Run `plangraph check` afterwards.
- A clean merge can still break a hand-off or a capacity rule (two people placing work in one sprint): `plangraph check` and `plangraph check --independent` are the guard, in CI and before a commit.

## 10. Which spec lines are tracked requirements

`plangraph ingest requirements` turns these lines of a spec into requirement nodes (and `check --stale --impact` watches them for change):

- rows of a table under an acceptance-criteria heading, with a CA or AC id;
- English EARS sentences (`When ..., the system shall ...`);
- Gherkin scenarios (`Given`, `When`, `Then`);
- bullets under a heading that ends in `Requirements`;
- any pattern in `config.json` `requirements.extra`: `[{ "heading": REGEX, "id_pattern": REGEX, "scope": "cross-cutting" | null }]`, read as criteria with a ref.

Any other line that starts with an id-like token (`N8`, `R3`, `3.`) is not tracked. `ingest requirements` reports it as `not tracked: FILE: N rows under "HEADING" (FIRST..LAST)`, so an edit to it is never silent: either add a `requirements.extra` entry for it or accept that it is outside change impact.

## 11. Fingerprints and volatile fields

Audit stamps stay out of ticket and epic nodes so a re-audit does not rewrite thousands of files and two branches that both audit merge clean.

- Moved out of nodes: the ref fields `audited_at`, `fp_files`, `fp_links`, `fp_prods`, `fp_reqs`, `jira_updated`, `rules`, the `fp` of each `plans` entry, and a ticket's `jira_status`. Everything else stays in the node (`plans` as `[{plan, task}]`, `files`, `verdict`, `impl_status`, links, xrefs, and any ref column this tool does not know).
- They live in `runs/fingerprints/<yyyy-mm>/<bh8>.jsonl` (`bh8` as in `events/`): one file per branch and month, one canonical JSON object per line, lines sorted, each (kind, key) once per file. A row is `{"at","key","kind":"ref"|"ticket", ...fields}` with `plan_fp` a list of `[plan, task, fp]`; `{"gone":true}` removes a pair. A row replaces every volatile field of its (kind, key); the winner over all files has the greatest `at`, then file path, then line.
- A node that still holds one of these fields is a data error: `check` reports it as `BAD_SCHEMA` and readers ignore the field. Nothing moves it: the tool never writes such a node.
- `maintain compact --ci` collapses the files to the winning rows of live nodes. `maintain compact --dropped` deletes dropped requirement nodes whose source is under `<plan dir>/cache/` and that no link names.
- A key rename (`record rename`, `ingest plan --was`) rewrites `key` and the producer keys of `fp_prods` in every fingerprint file.
- The index treats `runs/fingerprints/` as a source of its `ref` and `ticket` tables.

## 13. Extension nodes with fields

A node of an extension type `x-<sys>.<kind>` (`x-client.stakeholder`, `x-risk.item`, ...) is a file `nodes/ext/<h2>/<slug>~<h12>.pg` whose id is `pg:x-<sys>.<kind>/<id>` (the id as written, not percent-encoded; the hash is of that id). Beside its `links` and `xrefs` lines it may hold any `name "value"` lines: names are lower-case letters, digits and `_` (at most 32, not `id` or a collection field), values are strings of at most 2,000 characters with no control character, at most 40 fields.

`plangraph record node TYPE ID --set k=v --link REL=TARGET` writes one. `plangraph graph pg:<type>/<id>` prints its fields (inside an `<untrusted>` fence: they are data) and its links. Extension nodes are read from the files, not from the index: `g_nodes` and `g_links` stay byte-identical because the solver accepts them only in that form.

An extension node is archived with `plangraph record archive TYPE ID --reason TEXT`: it gains the reserved field `valid_to` (the UTC day) and the field `archived_reason`, keeps its other fields and its links, and `--undo` removes both fields. `plangraph record delete TYPE ID` removes the node file and the links the node itself holds; it refuses while another row links to the node, so no link is left pointing at nothing. `plangraph setup reset` removes `nodes/`, `events/`, `runs/`, `schedules/`, `history/`, `spec/`, `meta.jsonl`, `cache/`, the index and `.txn/`, and keeps `format.json` and `config.json` (`--config` removes `config.json` too); `plangraph setup init` then recreates a usable graph.

## 14. Workspace graph (3.0, P1)

The workspace root is the first directory above the working directory that holds `.plangraph/format.json` or a `.plangraphrc` (inside a `.plangraph` directory it is that directory's parent); without one the nearest `.git` ancestor, then the working directory, is the root. `plangraph setup init --workspace` makes `<root>/.plangraph/` its own git repository: it holds `.git/` and the `.gitignore` lines for the derived files (`cache/`, `plangraph.sqlite*`, `.txn/`); the parent repository, when there is one, excludes it through its local `.git/info/exclude` (never a tracked file). After every command that writes, one commit `plangraph: <command> (<a> added, <c> changed, <g> gone)` is made in that repository (author: the user's git identity, else `plangraph <plangraph@localhost>`; never pushed).

`plangraph ingest absorb PATH` adds the nodes of a child graph (`nodes/` only; events, runs and schedules are not absorbed) with the field `absorbed_from`, the child graph directory relative to the workspace root. A node whose id exists with different content (compared without `absorbed_from`, by the first 12 hex of the sha256 of its canonical file text) stays as it is and an open item with `key` `<node kind>:<id>`, `kind` `conflict` names both hashes. The child is only read.

## 15. History tier (format 4)

`history/<kind>/<shard>.jsonl` holds the whole estate an organization works in (tickets with their full text, repositories, commits, pull requests, pipelines, cloud resources, identity directories, documents, decisions) as sorted JSON Lines with an envelope on every row (`v`, `kind`, `id`, `src`, `seen`, `first_seen`, `h`, optional `gone` and `x`). The row schema of the 25 kinds, the id and shard rules, the limits (a shard at most 8 MiB, a row at most 4 MiB) and the index tables are in [HISTORY.md](HISTORY.md); the code is `lib/history/` (`writeHistoryRows`, `readHistory`, `listHistoryFiles`).

- It is committed with the rest of the graph; the shards are canonical text (keys sorted, LF), two loads of the same rows give identical bytes, and a refresh rewrites only the shards whose rows changed. There is no merge driver: a conflict shows as `CONFLICT_MARKERS`, which `plangraph check` reports.
- `plangraph check` validates every shard with the codes `BAD_LINE`, `CONFLICT_MARKERS`, `WRONG_KIND`, `BAD_SCHEMA`, `UNSORTED_SHARD`, `DUPLICATE_ID`, `BAD_HASH`, `WRONG_SHARD`, `OVERSIZE`, `SYMLINK` and (a warning) `NOT_CANONICAL`. `plangraph maintain fmt` rewrites the shards canonically and never touches a hash; `plangraph maintain compact` leaves `history/` alone; `plangraph setup reset` removes it.
- The index (section 5) gets one advisory table `h_<kind>` per kind, streamed from the shards, reloaded one shard at a time (the per-file hash in `source_file` decides), and not part of the content digest. `bin/plangraph-solve` accepts the `h_` tables as advisory.
- Scale: the ingest path reads ids, rows and counts per shard (from the index for a shard it holds unchanged, else streamed one shard at a time) and never holds a whole kind; a load writes only the shards whose bytes change, and marking rows gone writes only the shards that hold them. The numbers at 200,000 and 1,000,000 rows, where sorted JSON Lines stop being the right shape and the rule for moving a kind to append segments (a format change) are in [HISTORY.md](HISTORY.md) section 5, Limits at scale; `node scripts/history-scale.ts` measures them.

## 16. Spec coverage (`plangraph spec`)

Added without a format change: every new field and file is optional, a graph without them is valid, and a tool that does not know them ignores the files and keeps the fields. `FORMAT_VERSION` stays 5 and `maintain migrate` has no step for it.

- Config: `config.json` `spec` holds `documents` (at most 20 profiles: `id`, `path`, `lang`, `strip`, `modules`, `statements`, `id_pattern`), `lexicons.extra` (modal and stop words of a language the tool does not ship), `stages` (`[{id, doc?, deadline: YYYY-MM-DD}]`, owner-stated, never parsed from prose) and `link` (`top_k` tickets per statement, 5 by default; `bridge_top_k` project requirements per statement, 15; `min_score`; `bridge_min_score`, 0.08, the lower floor of the project requirements and never above `min_score`; `bands`, `synonyms`, `module_match`, and the switches `bridge`, `prior`, `history`, all on by default: character four-grams across languages, the module-to-epic prior, and the tracker words of the history tier). Every pattern passes `lib/regexsafe.ts` and a 200-character cap; a bad one is skipped and named by position (`BAD_PATTERN spec.documents[0].modules.line`), never by value. The shipped lexicons are data: `lib/spec/lexicon/<lang>.json` (English and Spanish). Their `suffixes` list and `stem_passes` (1 to 3, default 1) drive the stemming of the proposer: up to that many of the longest matching suffixes are stripped in a row, never leaving fewer than four letters; a language with no lexicon is not stemmed. Spanish ships `stem_passes` 3 because the measurement on a real project supported it (see the 3.3.0 entry of the changelog).
- Requirement nodes: ids are `R-<12 hex>` of the seed `<doc>|<module path>|<hash of the folded text>` (and `|<n>` for the nth identical statement of a module): never the line number, the ordinal or the file path, so re-wrapping, page markers, bullets or moving the file keep every id. Changed text is a new id; the old node is marked `gone` (or `dropped` with `--prune`) and, when a new statement of the same module shares at least half of its words, gets `superseded_by` pointing at it.
- Statements before the first module marker belong to a module of their own, `smod:<doc>:general` titled `(general)` (level 0): never an unplaced remainder. A declared module name and a heading are one module when the content words of one (folded, stemmed, without articles and prepositions) hold the other's. A list of items with no modal verb is read as requirements when it follows a lead line (a modal sentence, a title from the lexicon's `lead_in` such as `Alcances`, with or without a colon, or the profile's `statements.lead_in`), opens a module, follows a titled list of a module that already had one, or is the only content of a module with no modal sentence.
- Two kinds of list under a lead line. A scope or title list (`Alcances`, `Objetivo específico`: the lead has no modal and asks for no data) has requirements for items. An attribute list (the lead is itself normative, or asks for what a thing carries: `debe incluir:`, `con los siguientes datos`, `la información que se almacena es la siguiente:`) has attributes for items: each item of at most six words with no verb (a verb is an infinitive or a word of the lexicon's `verbs`, `verb_hints` or infinitive suffixes) is folded into the lead statement, which is emitted with `form` `attributes`, a `fields` list (at most 50 items of 60 characters) and a text that holds the items, so editing an item changes its id and fingerprint and makes its links suspect. An item with a verb stays a requirement of its own. `spec ingest` says how many items were folded and `--attributes` lists them.
- Requirements with `source` `spec:<doc>` are counted by `status --spec` only: the requirement counts of `status`, `flow status`, the traceability matrix and `ingest trace` leave them out.
- `spec/modules.jsonl` (committed): `id` (`smod:...`), `doc`, `title`, `level`, `parent`, `stage`, `line`, `expected` (a module the document declares), `code_module` (an owner-set `mod:` id that joins a spec module to a code module; kept across ingests). Rows of the ingested document are replaced, other documents' rows are kept.
- `spec/decisions.jsonl` (committed): `req`, `ticket` (empty for a requirement-level decision; a project requirement id with `kind` `requirement`), `fp`, `tfp` (with that kind; also on a ticket decision recorded with a quote), `decision` (`accepted rejected waived`), `covers` (`full partial`, or empty), `by`, `at`, `why`, and, on an acceptance, `confidence` (`low medium high`; absent on a row of 3.2.0, read as `medium`) and `quote` (the excerpt of the target's text the judge relied on). One decision per statement and target: a later decision about the same statement and target (an acceptance, a rejection, or an acceptance again) replaces the earlier row, and a reader that meets several rows for one pair (a file written by 3.2.0) takes the one with the latest `at`, the later row of the file on a tie. No migration is needed; the next write leaves one row per pair. A waiver and a `--complete` mark have no target and are told apart by `decision`. Rows are sorted by `req`, `ticket`, `decision`, one object per line with a fixed key order, so the file diffs cleanly.
- Evidence on `spec accept REQ TARGET [TARGET...]`: several targets in one call are recorded together or not at all. `--quote TARGET=TEXT` (repeatable, at most one per target; with a single target `TARGET=` may be left out) must be an exact excerpt of the target's current text: for a project requirement its text, for a ticket the text `spec propose` shows (summary, epic name, description, labels, history words). The comparison is after Unicode NFC and white-space collapse and nothing else: case, accents and punctuation count. A quote that does not match exits 2 with `--quote for TARGET: not an exact excerpt of its current text (...); nothing was written`; the message names the target, never echoes the quote, and no row or link of the call is written. `--confidence low` is refused (exit 2) for a full acceptance and for `--complete`: a weak inference may be recorded only with `--partial`, or rejected.
- `spec propose --json`: `data.statements` (`id`, `line`, `module`, `module_title`, `strength`, `text`, `lead` when the statement has one: full texts) and `data.proposals`, each candidate with its `text` in full (a project requirement: its text, its `pool` (the document it was written in) and `tickets`, the complete list of `{key, title}` it reaches; a ticket: its `title` and the text the proposer read). Texts are cut at 20000 characters. The human list keeps 5 project requirements per statement and cut texts; `--full` prints everything uncut with the titles of the reaching tickets, `--top K` (1 to 20) sets how many of each kind.
- Links: a confirmed pair is a `satisfies` link from the ticket to the requirement with `attrs` `why: spec-confirmed`, `covers` (`full` or `partial`), `fp` (the requirement's `fp` at confirmation), `by`, `at` and an optional `note`. `ingest trace` rewrites only `why: coverage` links, so these survive it. A link is suspect when its `fp` differs from the requirement's, or when its target was superseded; `check --spec` fails on it and `spec accept REQ --suspect-ok` re-stamps it.
- The bridge: a decision may name a project requirement (a requirement node not read from a spec document: `source` not `spec:*`, no `doc`, not dropped or gone) instead of a ticket. The decision row then has `kind` `requirement`, `ticket` holds the requirement id, and `fp` and `tfp` are the fingerprints of the tender statement's and of the project requirement's folded text when it was accepted. No link row is written. The statement reaches the tickets that satisfy the project requirement (`satisfies` links), so it is covered when they exist and `specified` when none does; its done state follows those tickets (a ticket counts as done through `isClosed`, as in `status --modules`). A change of either text, or a replaced statement, makes the decision suspect (`check --spec`, `spec accept REQ --suspect-ok`). `status --spec` prints three layers per module: tender requirements, with an accepted project requirement, reaching at least one ticket, done.
- Coverage states, computed from nodes, links and decisions (nothing is stored): `covered`, `partial`, `specified`, `pending` (a proposal of medium or high confidence waits), `uncovered`, `waived`, `informational` (a note or the client's own duty: kept, never counted).
