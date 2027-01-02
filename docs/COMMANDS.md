# Less common commands and options

The everyday commands are in the [README](../README.md#commands). These commands and options are used less often or only by hooks. `plangraph explain` and the usage line of a command give the full synopsis.

## Commands

| Command | Does |
|---|---|
| `plangraph check commit-msg FILE` | the commit-msg hook: warns, or with `commit_key.mode: "block"` refuses, a message that names no ticket key |
| `plangraph maintain bootstrap [--dry-run] [--hook-json]` | builds the local, git-ignored graph of a new project; `--hook-json` is the session hook form |
| `plangraph spec ingest [DOC...]` | reads the configured specification documents into requirements ([FORMAT.md](FORMAT.md) section 16) |
| `plangraph spec propose` | ranks candidate tickets for requirements without a confirmed link |
| `plangraph spec accept REQ TARGET...`, `plangraph spec reject REQ TARGET`, `plangraph spec waive REQ --why TEXT` | record your decision on a pair or a requirement |
| `plangraph spec gaps`, `plangraph spec delivered` | what has no ticket; how far each requirement is delivered |
| `plangraph spec audit sample`, `plangraph spec label`, `plangraph spec rejudge --changed` | second-reader audit of the accepted decisions |

## Options

| Option | Command | Meaning |
|---|---|---|
| `--stage ID` | `status --spec` | only the modules of one stage |
| `--allow-duplicate` | `ingest saved` | import issues already cached under another Jira site |
| `--from-links [--write]` | `record link plan` | link tasks to tickets from the matches `check --links` lists |
| `--overwrite-owner`, `--status` | `record schedule tracker` | change the owner of an existing row; copy the tracker status |
| `--reqs`, `--from-cache` | `record fingerprints` | stamp only criteria without a stamp; take statuses from the tracker cache |
| `--plans`, `--redo` | `setup takeover` | read saved plan documents as scope; run finished steps again |
| `--edges` | `record audit` | record each blocker an audit named as a `needs` link |
| `--hook-json` | `maintain card` | the session hook form |
| `--max-age SECONDS`, `--if-changed` | `maintain refresh` | hook forms: skip when refreshed recently, or when nothing changed |
| `--tokens-per-unit N` | `maintain units` | size of the audit bundles |
| `--lang L` | `spec init` | the language of the document |
