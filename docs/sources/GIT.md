# The git and docs sources

Two read-only adapters behind the source port (`lib/sources/port.ts`). They read clones, never a network, and hand drafts of the history kinds (`docs/HISTORY.md`) to a sink. One load unit is one repository.

| Source | Code | Kinds written |
|---|---|---|
| `git` | `lib/sources/git/` | `repo`, `commit_ref`, `package`, `edge` |
| `docs` | `lib/sources/docs/` | `doc`, `edge` |

## Using them

```ts
import { createGitSource, memoryWatermarks } from './lib/sources/git/index.ts';
import { createDocsSource } from './lib/sources/docs/index.ts';

const watermarks = memoryWatermarks();             // or any store that gets and sets short text by key
const git = createGitSource({ roots: ['/work/clones'], watermarks });
for (const unit of await git.plan(ctx)) await git.load(unit, sink, ctx);   // SourceRun: fetched, expected, written, openItems, errors
```

`roots` are clone folders or folders that hold clones (walked up to four levels down; a clone is never entered). Any folder works: it does not have to be the working directory. The only process the adapters start is `git`, through an injected runner:

```ts
type GitExec = (cwd: string, args: readonly string[], opts?: { input?: string; maxBytes?: number }) => Promise<Buffer>;
```

The default runner is `lib/gitsafe.ts` `gitBytes` (safe flags, allowlisted environment, no shell). A test passes its own runner, so no test needs a network or a real clone folder.

Options common to both sources: `roots`, `exec`, `discover` (find clones under a root), `watermarks`, `full`, `tracker` (default `jira`), `projects` (the tracker's project keys). Git only: `stats` (`lines`, the default: files, insertions and deletions per commit; `files`: files only, about ten times faster on a large history because git compares trees instead of diffing every file; `none`), `batchSize` (rows per write, 5000), `readmeBytes` (16384). Docs only: `maxTextBytes` (200000), `maxDocs` (2000), `textKinds` (default all), `lastModified` (default on).

## Repository identity

The unit id is the repo id `<host>/<path>`, lower case, from the `origin` remote (any remote when there is no origin):

| Remote | Repo id |
|---|---|
| `https://dev.azure.com/Org/Project%20X/_git/Repo`, `git@ssh.dev.azure.com:v3/Org/Project/Repo`, `https://org.visualstudio.com/[DefaultCollection/]Project/_git/Repo` | `azure-devops/org/project x/repo` |
| `https://github.com/Owner/Repo.git`, `git@github.com:Owner/Repo.git` | `github/owner/repo` |
| `https://gitlab.com/group/sub/repo` | `gitlab/group/sub/repo` |
| any other host | `<host>/<path>` |
| no remote, a local path | `local/<folder name>` |

`name`, `org`, `project` keep the remote's spelling. A user name, password or token in a url is dropped and never reaches a row. Two clones of one repository give one unit (the first by path); the others are listed by `duplicates()`.

Naming a clone costs one git process (two when it has no `origin`). `plan(ctx, only)` with repository ids (`ingest source --unit`) asks only the clones remembered for those ids: a whole plan stores the folder of every repository under `git-clone:<repo id>` (docs: `docs-clone:<repo id>`) in the watermark store, and a plan for some ids is answered from those folders when each is still a clone under the roots and still has that id. Otherwise, and without a store, it is a whole plan (so is `ingest source --full`, which answers no watermark). A second clone of a repository that appears earlier in path order is therefore picked up by the next whole plan, not by a plan for that id.

## What the git source writes

- `repo`: `host`, `org`, `project`, `name`, `url`, `default_branch` (origin/HEAD, else the checked-out branch, else main, master, develop, trunk), `commit_count`, `first_commit`, `last_commit` (the default branch's tip), `contributors` (person, commits, first, last; the 500 with most commits), `commits_by_year`, `branches {count, stale_90d}` (local and remote-tracking branches by name; stale = tip older than 90 days at `ctx.now()`), `tags`, `languages` (file extension counts), `top_level_dirs`, `build {frameworks, sdk_versions, package_managers, lockfiles}`, `packages`, `codeowners`, `docs` (ids of the document rows the docs source writes), `submodules`, `readme_text`. `x["git.settings_files"]` lists the paths of `appsettings*.json`, `local.settings.json`, `launchSettings.json`, `web.config`; their content is never read. `x["git.codeowners_file"]` names the CODEOWNERS file used.
- `commit_ref`, every commit reachable from a branch, remote-tracking branch or tag: `sha`, `date` (author date, UTC), `author` (a person id from `ctx.person({system:'git', name, email})`), `subject`, `work_items`, `files_changed`, `insertions`, `deletions` (absent for merges; `insertions` and `deletions` also when `stats` is `files`, all three when it is `none`). `x["git.committer"]` (person id) when it differs from the author, `x["git.committed"]` when the commit date differs, `x["git.parents"]` for merges. No diffs.
- `package`: one row per package a manifest names, id `<ecosystem>:<name>` as the manifest spells it (nuget and pip names are case-insensitive, so consumers compare them without case).
- `edge`:

| Edge | From -> to | Confidence | Evidence |
|---|---|---|---|
| `references` | commit_ref -> `<tracker>:<KEY>` | deterministic | `commit_key` (the key is in the subject or body, ref = sha), `branch_name` (the commit is only on a branch whose name carries the key, ref = branch) |
| `owns` | person -> repo | declared | `declared` (ref = `<CODEOWNERS file>:<pattern>`); only owners that are an email or `@user`, never a team |
| `pins` | repo -> package | declared | `declared` (ref = `<manifest path>@<version spec>`) |

The schema's edge types have no `mentions`; `references` is the type for a commit that names a ticket.

### Ticket keys

A key is two to ten letters or digits starting with a letter, a dash and a number (`ACME-12`), upper case, not part of a longer word or number (`CVE-2024-1234`, `UTF-8`, `SHA-256` are not keys; `projects` turns this into an exact list and then also accepts lower-case keys in branch names). At most 20 per commit.

### Manifests

Read from the object store of the default branch (never the working copy): `*.csproj`, `*.fsproj`, `*.vbproj`, `Directory.Packages.props`, `Directory.Build.props`, `packages.config`, `global.json`, `package.json`, `pyproject.toml` (PEP 621 and poetry), `requirements*.txt`, `Cargo.toml`, `go.mod` (direct requirements only), `pom.xml`, `.nvmrc`, `.node-version`, `.python-version`. Facts: target frameworks (`net6.0`, `net48`), library frameworks (react, django, ...), SDK and runtime versions (`dotnet:8.0.100`, `node:>=20`, `python:^3.11`), package managers, lockfile paths, and direct dependencies with scope (`prod`, `dev`, `central`, `peer`, `optional`, `build`) and the file they came from. Files over 256 KB are not read (an open item says which).

## What the docs source writes

- `doc`, one per markdown file (`.md`, `.mdx`, `.markdown`) outside dependency and build folders: `doc_kind` by path (`readme`, `agent_instructions` for CLAUDE.md, AGENTS.md, GEMINI.md, copilot instructions and `.claude/`, `adr`, `plan`, `spec`, `runbook`, `register`, else `other`), `title` (front matter, else first level-1 heading, else file name), `headings` (outside code fences, at most 100), `size`, `last_modified` (newest commit on the default branch that touched the path), `refs` (`work_items`, and `repos` for Azure DevOps and GitHub urls), `text` (capped), `h_content` (`sha256:` of the full text). `x["docs.truncated"]` marks a cut text; `x["docs.secret_hints"]` names the rules of the secrets removed from the text.
- `edge`: `documents`, doc -> `<tracker>:<KEY>`, deterministic, evidence `doc_text` (ref = path).

Text is capped at `maxTextBytes` (cut on a character boundary) and again so the whole row stays under `MAX_ROW_BYTES`; a document over 4 MiB gets a row without text and a `limit` open item.

## Never emitted

Files named `.env*`, `*.pfx`, `*.p12`, `*.pem`, `*.key`, `*.jks`, `id_rsa` and similar, `.npmrc`, `secrets.json` are never requested from git, whatever the allowlist says. Settings files are recorded by path only. Credentials in remote urls are dropped. A password or key in a document or a README is removed before the text is hashed or cut (docs/HISTORY.md, Secrets); for a document it also becomes an `unverified` open item that names the rule, never the value.

## Incremental loads and reconciliation

State is a watermark per repository, kept by the caller through `Watermarks { get(key), set(key, value) }`: key `git:<repo id>` (the sorted tips of all branches, remote-tracking branches and tags, joined by commas) and `docs:<repo id>` (the default branch's tip). No store means every load reads everything.

| Situation | What happens |
|---|---|
| no watermark, or `full: true` | full read. The adapter then marks gone every `commit_ref` and `references` edge of the repository that is no longer reachable |
| watermark, new tips | `git log --stdin` with the new tips and `^old tips`: only new commits become rows. The repo row is rebuilt from a light pass over all commits, so counts and contributors stay whole. Commit rows and their edges are never marked gone |
| watermark, nothing new | no commit rows, no writes other than the repo row; docs: nothing read |
| watermark names a commit the clone no longer has | the whole history is read again and a `gap` open item says why |
| any read failed (log, tree, files) | `errors` says what; nothing is marked gone, the watermark does not move, the repo row leaves out counts it could not compute |
| a cap was hit (`maxDocs`) | the batch is partial: nothing is marked gone |

Packages, `pins`, `owns` and documents come from the tree, which is read whole every time, so on any complete load the adapter marks gone the ones that are no longer there (through `sink.existingIds` and `sink.markGone`). Commit batches are never passed as `complete`: the adapter reconciles by itself because it knows which part it read. `SourceRun.expected` is git's own count (`rev-list --count` over the same range) for commits and the number of documents in the tree for docs; `fetched` equals it unless a read failed.

## Open items an adapter returns

| Class | When |
|---|---|
| `limit` | shallow clone; too many contributors, tags, documents, manifests or packages (lists are cut, the text says where); a manifest over 256 KB; a document over 4 MiB; the log with statistics could not be read in one piece (commits then have no line counts); a row cut to stay under the row cap |
| `gap` | the old watermark is gone (history rewritten); `last_modified` could not be read |
| `unverified` | secret-looking text in a document |

## Caps

500 contributors, 500 tags, 3000 packages, 500 CODEOWNERS rules, 2000 documents (`maxDocs`), 400 manifests, 100 submodules, 100 top-level directories, 30 languages, 20 ticket keys per commit, 16 KiB of README on the repo row, 200000 bytes of document text (`maxTextBytes`). A row over `MAX_ROW_BYTES` loses its README text (repo) or has its text shortened (doc). The document cap is a `limit` open item of the repository with the number left out and their folders; documents stored with cut text are named in one `limit` item, `docs-text:<repo id>`.

## Tests

`test/sources-git-pure.test.ts`, `test/sources-git-acme.test.ts`, `test/sources-docs-pure.test.ts`, `test/sources-docs-acme.test.ts` (helpers in `test/sources-git-kit.ts`). The acme tests build the two synthetic repositories with real git in temp folders and compare every commit with the plan that generated it.
