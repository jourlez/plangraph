# The git and docs sources

Two read-only adapters behind the source port (`lib/sources/port.ts`). They read clones, never a network, and hand drafts of the history kinds (`docs/HISTORY.md`) to a sink. One load unit is one repository.

| Source | Code | Kinds written |
|---|---|---|
| `git` | `lib/sources/git/` | `repo`, `commit_ref`, `package`, `edge` |
| `docs` | `lib/sources/docs/` | `doc`, `edge` |

## Settings

Both are configured by default: with no `sources.git` or `sources.docs` key in `<data dir>/config.json` they read the clones under the workspace root.

```json
{
  "sources": {
    "git":  { "roots": ["repos"], "stats": "files", "projects": ["ACME"] },
    "docs": { "files": [{ "path": "notes/release-map.md", "as": "release-map.md" }], "max_text_bytes": 500000 }
  }
}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `git.roots` | list of folders (at most 50) | the workspace root | clone folders, or folders that hold clones. A relative folder is taken from the workspace root; `--root PATH` replaces the list for one run |
| `git.stats` | `lines`, `files` or `none` | `lines` | what is read of each commit's change: files, insertions and deletions; files only (about ten times faster on a large history, because git compares trees instead of diffing every file); nothing |
| `git.projects` | list of tracker project keys | `jira.projects`, else none | only these prefixes are ticket keys; lower case is then accepted in branch names. Used by the docs source too |
| `git.tracker` | text | `jira` | the tracker in work item ids (`<tracker>:<KEY>`). Used by the docs source too |
| `docs.roots` | list of folders (at most 50) | `git.roots`, else the workspace root | clones to read documents from |
| `docs.files` | list of paths, or `{"path", "as"}` | none | extra text files outside any clone, read from disk as the unit `local/files` (docs/sources/CONFIG.md) |
| `docs.max_docs` | integer 1 to 100000 | 2000 | documents per repository, the first by path |
| `docs.max_text_bytes` | integer 1024 to 4 MiB | 200000 | bytes of text kept per document |
| `docs.text_kinds` | list of `plan`, `spec`, `adr`, `readme`, `agent_instructions`, `runbook`, `register`, `other` | all | the kinds whose text is stored; the others keep title, headings and references |
| `docs.last_modified` | boolean | `true` | read the last change of each document from the log |

**A changed setting and the watermark.** A repository whose refs did not move is not read again. Changing `stats`, `projects` or `tracker` makes the git source rebuild the repository row, but commits already stored are not rewritten; changing a `docs` setting that shapes the rows (`max_docs`, `max_text_bytes`, `text_kinds`, `last_modified`, or the git `projects` and `tracker`) makes the docs source read every clone again. Run `plangraph ingest source git --full` to apply a git change to commits already stored.

## Permissions

Read access to the clone folders and `git` on `PATH`. No network, no credential, no trust decision: the only git commands are `log`, `rev-list`, `rev-parse`, `for-each-ref`, `ls-tree`, `cat-file` and `config --get`.

## Use from code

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

The default runner is `lib/gitsafe.ts` `gitBytesAsync` (safe flags, allowlisted environment, no shell). A test passes its own runner, so no test needs a network or a real clone folder.

Options common to both sources: `roots`, `exec`, `discover` (find clones under a root), `watermarks`, `full`, `tracker`, `projects`. Git only: `stats`, `concurrency` (clones read at the same time, the machine's cores and at most 6), `batchSize` (rows per write, 5000), `readmeBytes` (16384). Docs only: `maxTextBytes`, `maxDocs`, `textKinds`, `lastModified`, `files`, `aliases`.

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

A commit that names a ticket is `references`; a document that names one is `documents`.

### Ticket keys

A key is two to ten letters or digits starting with a letter, a dash and a number (`ACME-12`), upper case, not part of a longer word or number (`CVE-2024-1234`, `UTF-8`, `SHA-256` are not keys; `projects` turns this into an exact list and then also accepts lower-case keys). At most 20 per commit (the first 16 KiB of the message is scanned).

### Manifests

Read from the object store of the default branch (never the working copy): `*.csproj`, `*.fsproj`, `*.vbproj`, `Directory.Packages.props`, `Directory.Build.props`, `packages.config`, `global.json`, `package.json`, `pyproject.toml` (PEP 621 and poetry), `requirements*.txt`, `Cargo.toml`, `go.mod` (direct requirements only), `pom.xml`, `.nvmrc`, `.node-version`, `.python-version`. Facts: target frameworks (`net6.0`, `net48`), library frameworks (react, django, ...), SDK and runtime versions (`dotnet:8.0.100`, `node:>=20`, `python:^3.11`), package managers, lockfile paths, and direct dependencies with scope (`prod`, `dev`, `central`, `peer`, `optional`, `build`) and the file they came from. Manifests over 256 KB are not read (an open item gives the count and the first path). A CODEOWNERS or `.gitmodules` file over 1 MiB and a README over 4 MiB are not read.

## What the docs source writes

- `doc`, one per markdown file (`.md`, `.mdx`, `.markdown`) outside dependency and build folders: `doc_kind` by path (`readme`, `agent_instructions` for CLAUDE.md, AGENTS.md, GEMINI.md, copilot instructions and `.claude/`, `adr`, `plan`, `spec`, `runbook`, `register`, else `other`), `title` (front matter, else first level-1 heading, else file name), `headings` (outside code fences, at most 100), `size`, `last_modified` (newest commit on the default branch that touched the path), `refs` (`work_items`, and `repos` for Azure DevOps and GitHub urls), `text` (capped), `h_content` (`sha256:` of the full text). `x["docs.truncated"]` marks a cut text; `x["docs.secret_hints"]` names the rules of the secrets removed from the text. A document names at most 50 ticket keys and 20 other repositories.
- Extra files (`docs.files`): the unit `local/files`, one `doc` row per file (`.md`, `.mdx`, `.markdown`, `.txt`), id `local/files:<absolute path>` or `local/files:<as name>`. A missing file, a link, a folder, a secret file or another type is left out and reported as a `gap`.
- `edge`: `documents`, doc -> `<tracker>:<KEY>`, deterministic, evidence `doc_text` (ref = path).

Text is capped at `maxTextBytes` (cut on a character boundary) and again so the whole row stays under `MAX_ROW_BYTES`; a document over 4 MiB gets a row without text and a `limit` open item.

## Never emitted

Files named `.env` and `.env.*`, `*.pfx`, `*.p12`, `*.pem`, `*.key`, `*.jks`, `*.keystore`, `*.ppk`, `*.kdbx`, `*.publishsettings`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `secrets.json`/`.yml`/`.yaml`, `credentials` and `credentials.json` are never requested from git by these two sources (the `settings` source reads setting names from example `.env` files, docs/sources/SETTINGS.md). Settings files are recorded by path only. Credentials in remote urls are dropped. A password or key in a document or a README is removed before the text is hashed or cut (docs/HISTORY.md, Secrets); for a document it also becomes an `unverified` open item that names the rule, never the value.

## Incremental loads and reconciliation

State is a watermark per repository, kept by the caller through `Watermarks { get(key), set(key, value) }`: key `git:<repo id>` (the sorted tips of all branches, remote-tracking branches and tags, then a digest of the refs, the default branch and the options with the time of the read) and `docs:<repo id>` (the default branch's tip). No store means every load reads everything. A git mark is ignored when the repository has no commit rows in the history (they were reverted or removed).

| Situation | What happens |
|---|---|
| no watermark, or `full: true` | full read. The adapter then marks gone every `commit_ref` and `references` edge of the repository that is no longer reachable |
| watermark, new tips | `git log --stdin` with the new tips and `^old tips`: only new commits become rows. The repo row is rebuilt from a light pass over all commits, so counts and contributors stay whole. Commit rows and their edges are never marked gone |
| watermark, same refs and options | git: nothing is read or written for seven days, then the repo row is rebuilt (the age of branches moves with time); docs: nothing read while the default branch is where it was |
| watermark names a commit the clone no longer has | the whole history is read again and a `gap` open item says why |
| any read failed (log, tree, files) | `errors` says what; nothing is marked gone, the watermark does not move, the repo row leaves out counts it could not compute |
| a cap was hit (`maxDocs`) | the batch is partial: nothing is marked gone |

`pins`, `owns` and documents come from the tree, which is read whole whenever the repository is read, so on any complete read the adapter marks gone the ones that are no longer there (through `sink.existingIds` and `sink.markGone`). Commit batches are never passed as `complete`: the adapter reconciles by itself because it knows which part it read. `SourceRun.expected` is git's own count (`rev-list --count` over the same range) for commits and the number of documents in the tree for docs; `fetched` equals it unless a read failed.

## Open items an adapter returns

| Class | When |
|---|---|
| `limit` | shallow clone (`needs`: `git fetch --unshallow`); too many contributors, tags, documents, manifests or packages (lists are cut); a manifest over 256 KB; the log with statistics could not be read (commits then have no change counts); more commit detail in a month than one history file takes (largest commits lose their paths); the repo row over the row cap (README text left out); too many ref tips to remember (every run reads the whole history); document cap; document text cut (`docs-text:<repo id>`); a document over 4 MiB |
| `gap` | the old watermark is gone (history rewritten); a clone with tags but no branch; `last_modified` could not be read; an extra file that was left out |
| `unverified` | a secret was found in a document and removed |

## Errors and what to do

These are `errors` of the run. Nothing is marked gone and the watermark does not move; fix the cause and run the source again.

| Error | Likely cause, what to do |
|---|---|
| `refs: git could not list the refs of the clone` | damaged clone or no read access: `git -C <clone> for-each-ref` shows why |
| `commit log: ...`, `aggregate log: ...` | git failed or the output passed 512 MiB: `git -C <clone> fsck`, or `"stats": "files"` for a very large history |
| `branch tickets: the branch log could not be read` | same as above; commits keep the keys of their messages |
| `tree: the file list of the default branch could not be read` | missing objects (a partial or damaged clone): fetch again |
| `files: ...` | file contents could not be read (missing objects, or more than 256 MiB in one call) |

## Caps

500 contributors, 500 tags, 3000 packages, 500 CODEOWNERS rules, 2000 documents (`maxDocs`), 400 manifests, 100 submodules, 100 top-level directories, 30 languages, 20 ticket keys per commit, 16 KiB of README on the repo row, 200000 bytes of document text (`maxTextBytes`). A row over `MAX_ROW_BYTES` loses its README text (repo) or has its text shortened (doc). The document cap is a `limit` open item of the repository with the number left out and their folders; documents stored with cut text are named in one `limit` item, `docs-text:<repo id>`.

## Tests

`test/sources-git-pure.test.ts`, `test/sources-git-acme.test.ts`, `test/sources-docs-pure.test.ts`, `test/sources-docs-acme.test.ts` (helpers in `test/sources-git-kit.ts`). The acme tests build the two synthetic repositories with real git in temp folders and compare every commit with the plan that generated it.
