# The settings source

Read-only adapter behind the source port (code in `lib/sources/settings/` and `lib/settings/names.ts`). It records **names** of application settings, never values, and which repository declares and which reads each one.

## Settings (`sources.settings`)

```json
{"sources": {"settings": {"roots": ["repos"], "max_files": 50000}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `roots` | list of folders (at most 50) | `sources.git.roots`, else the workspace root | clones to read |
| `max_files` | 1 to 200000 | 20000 | files read per repository |

`{"sources": {"settings": {}}}` is enough. `--root PATH` replaces the roots for one run.

## Permissions

None beyond reading the local clones: only `git` runs, on the default branch of each clone, and no network is used.

## What it reads

| Kind | Files | Relation |
|---|---|---|
| settings files | `appsettings*.json`, `local.settings.json`, `launchSettings.json` | `declares` |
| examples and containers | `.env.example` (`.sample`, `.template`), compose `environment:`, Dockerfile `ENV`, Bicep `appSettings`, container `env` and `appsettings` configurations | `declares` |
| code | C#, Razor, JavaScript, TypeScript, Python, Go, Java, Rust, PowerShell calls that name the setting in a literal | `reads` |

A real `.env` file, `secrets.json` and key files are never opened, nor vendored files. `A__B` is the setting `A:B`. Names of system variables (`PATH`, `HOME`, `CI`, ...) are skipped. A key that looks like a value (an id, a token, a host name) is refused and counted.

**Not covered**, and said by every answer about a setting: live app and slot settings, Key Vault, App Configuration, settings kept in a database, pipeline variables and `.env` files. "Declared and never read" or "read and never declared" is a candidate, not a fact.

## Rows

One `setting` row per name (`setting:<name>`) and `edge` rows `declares` / `reads` from the repository, with up to five files as evidence.

## Example

```text
$ plangraph find Smtp:Host
id    setting setting:Smtp:Host Smtp:Host [key,label]
settings are read from repository files only; not covered: live app and slot settings, Key Vault, App Configuration, settings kept in a database, pipeline variables, .env files

$ plangraph impact Smtp:Host
resolved Smtp:Host -> setting:Smtp:Host
setting:Smtp:Host: 3 nodes
settings are read from repository files only; not covered: live app and slot settings, Key Vault, App Configuration, settings kept in a database, pipeline variables, .env files
watch-outs (3 of 3):
<untrusted src="watch-outs" n="9cad02eb" len="273">
- orders-api CLAUDE.md [Known landmines]: Gotcha: closing an order twice sends two mails.
- orders-api CLAUDE.md [Known landmines]: Never rename a procedure parameter: callers bind by name.
- web-portal README.md [Warnings]: `orders-api` caches the order list for a minute.
</untrusted>
down 1 repo github/acme/orders-api orders-api [deterministic]
down 2 resource github:acme/orders-api/production orders-api/Production [deterministic]
down 2 pipeline github:acme/orders-api/workflow/55 Deploy [declared]
```

`trace Smtp:Host` shows the edges (`declares`, `reads`). The trace of a repository leaves them out unless asked: `plangraph trace github/acme/orders-api --type declares`.

## Limits and failures

| Limit or failure | What happens |
|---|---|
| a file over 1 MiB | not read; a `limit` open item names the files |
| more than `max_files` files | settings files are read first; a `limit` open item says how high to raise `max_files`; nothing is marked gone |
| a settings file that is not readable JSON | its names are not taken; a `gap` open item |
| keys that look like values | not taken; a `limit` open item with the count |
| git cannot list or read | an error in the unit; nothing is marked gone |

An unchanged clone is not read again; `--full` reads every clone.

Names that differ only in letter case keep one row each, with its spelling. `find`, `trace` and `impact` answer them as one setting when a configuration file, Bicep file, C# or PowerShell code names one of them, because .NET and Windows ignore case; other platforms tell them apart.
