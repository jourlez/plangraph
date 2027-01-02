# The catalog source

Read-only adapter behind the source port (`lib/sources/port.ts`). It reads what teams and tools have already declared about how repositories relate: Backstage descriptors, CODEOWNERS, CycloneDX SBOMs and exported edge files. It reads the default branch tree of every clone through git, never runs code, never touches a network, and never collects telemetry.

| Source | Code | Kinds written |
|---|---|---|
| `catalog` | `lib/sources/catalog/` | `edge` (types `in`, `uses`, `owns`, `pins`), `package` |

## Configuration

```json
{"sources": {"catalog": {"sbom": ["/data/shop.cdx.json"], "edge_files": ["/data/runtime-edges.jsonl"]}}}
```

| Key | Type | Default | Meaning |
|---|---|---|---|
| `roots` | list of folders | `sources.git.roots` | clones to read, as for `git` |
| `files` | list of file paths | none | extra Backstage descriptor files, for example one kept outside the repositories. A relative path is taken from the workspace root. A file inside a clone also ties its entities to that repository |
| `sbom` | list of file paths | none | CycloneDX JSON files. A file inside a clone pins that repository; a file outside gives package rows and package-to-package edges but nothing to pin |
| `edge_files` | list of file paths | none | edge files (section "Edge files") |

A source with no `catalog` key is not configured: `ingest source all` skips it (`"catalog": {}` turns it on with the clones only). A missing file, a link, a folder or a file over its size cap (descriptor 1 MiB, SBOM 32 MiB, edge file 16 MiB) is skipped with an open item, and a source that could not be read never causes rows of an earlier run to be marked gone.

## Permissions and running it

Read access to the clones and the files; no network, no credential, no trust decision.

```text
plangraph ingest source catalog
```

## Errors and what to do

| What you see | What to do |
|---|---|
| `not configured` | add `"catalog": {}` or some keys under `sources` |
| `gap` naming a line of a descriptor | write that part with the YAML features below |
| `gap` `The ... file does not exist or cannot be read` or `Not a regular file, or over N MiB` | correct the path under `sources.catalog`; links are not followed |
| `gap` `N line(s) of the edge file were refused` | fix the lines against the table of "Edge files" |
| `errors`: `tree: ...` or `files: ...` | git could not read the clone; fetch it again. Nothing of it is marked gone |

## Units

One unit per clone (the repository id: its descriptors and CODEOWNERS), `local/files` (when `files` is set), `sbom` (the SBOMs of the clones and the `sbom` paths, together, because a package and a dependency are shared across repositories) and `edge_files` (when set).

## Backstage descriptors

`catalog-info.yaml` and `catalog-info.yml` anywhere in the tree (at most 50 per repository, 1 MiB each). Kinds read: `Component`, `API`, `System`, `Resource`; every other kind (`Group`, `User`, `Domain`, `Location`, `Template`) is skipped. The format is https://backstage.io/docs/features/software-catalog/descriptor-format.

An entity has no row of its own (there is no entity kind in the history); it is an id in edges: `catalog:<kind>:<namespace>/<name>`, lower case, for example `catalog:component:default/orders-api`. A reference in the file is `[kind:][namespace/]name`; a missing kind is the default of the field (`api` for the API fields, `component` for `dependsOn` and `subcomponentOf`, `system` for `spec.system`, `group` for `spec.owner`) and a missing namespace is the entity's own.

| Descriptor | Edge | Direction |
|---|---|---|
| the entity is declared in the repository | `in` | entity -> repository id |
| `spec.owner` | `owns` | `owner:<kind>:<namespace>/<name>` -> entity |
| `spec.system` | `in` | entity -> system |
| `spec.subcomponentOf` | `in` | entity -> parent component |
| `spec.providesApis` | `in` | API -> the component that provides it |
| `spec.consumesApis` | `uses` | component -> API |
| `spec.dependsOn` | `uses` | component -> the entity it names |

Confidence is `declared`; the evidence is `catalog_info` with the file path and the entity (`catalog-info.yaml#catalog:component:default/orders-api.spec.owner`). At most 200 items of `providesApis`, `consumesApis` and `dependsOn` are read per entity. An entity declared in two units is reported as a `conflict` open item and both sets of edges are kept. Relations are not linked to `api_operation` rows: a descriptor names an API entity, not a document.

### The YAML subset

There is no YAML library. `lib/sources/catalog/yaml.ts` reads a strict subset and refuses the rest with the line number; a refused document is one open item and the other documents of the file still read.

Read: block mappings and lists (a list may sit at the key's indent), plain, `'single'` and `"double"` quoted scalars on one line, comments, `|` and `>` block scalars (`-` and `+` chomping), `[]`, `{}`, a flow list of scalars `[a, b]`, and several documents separated by `---`. Plain scalars are strings except `true`, `false` and `null`/`~`/nothing.

Refused: anchors and aliases, tags, directives, the merge key `<<`, complex keys `? `, a flow mapping with content (`{a: b}`), nested or multi-line flow collections, a scalar continued on the next line (quote it or use `|`), a tab in indentation, a duplicate key, odd indentation, a key `__proto__`, control characters. Caps: 1 MiB per file, 200 documents, 20000 lines per document, nesting 32, 16384 characters per scalar, 1000 keys per mapping, 5000 items per list, 100000 values per document.

## CODEOWNERS

`.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS`: the first that exists, in GitHub's order. Every file of the tree (vendored folders left out, at most 100000) is matched against the rules; of the rules that match a path the last wins, and a rule with no owner leaves the path unowned. Section headers (`[Name]`) are skipped. At most 1000 rules are read and a file over 1 MiB is not read (an open item says so). The matching glob is the one the git source uses, bounded by a work limit (an open item says when it is hit; the edges found so far are written and no old edge is marked gone).

| Owner written | Edge |
|---|---|
| `@org/team` | `owns` from `owner:@org/team` (lower case) to the repository |
| an email or `@login` | `owns` from the person id the identity helper (`ctx.person`) gives, to the repository |

Evidence: `codeowners`, `<file>:<pattern>`, the weight is the number of files the pattern gave that owner (the five largest patterns). An owner with at least one file has an edge, so the weight tells a catch-all owner from an owner of one folder. The git source also writes `owns` edges for people from the same file (and `pins` edges from manifests); the catalog source does not rewrite an edge the git source already owns, and a sweep only marks gone the edges of its own source (`src.system` and `src.native_id`; `existingIds` takes an optional `lane` for this). An owner handle that is neither an email, a login nor a team is an open item.

## CycloneDX SBOMs

CycloneDX JSON (ECMA-424, https://cyclonedx.org/specification/overview/), from the `sbom` paths and from files committed in a clone named `bom.json`, `*.cdx.json` or `*.bom.json` (at most five per repository; one that is not CycloneDX is silently not an SBOM). Components nest up to 8 levels, at most 50000 per document and 100000 dependency pairs (an open item says when a document is cut). An SBOM committed in a clone that is over 32 MiB is passed over without an open item.

- A component with a package URL (purl) becomes a `package` row, id `<ecosystem>:<name>` as the git source names them: `npm:@scope/name`, `nuget:Name`, `pip:name` (purl type `pypi`), `go:<module path>` (`golang`), `maven:<group>:<artifact>`, `cargo:name`; any other purl type is its own ecosystem. A component without a purl has no ecosystem and is not a package (counted in the run's `excluded`).
- A document inside a clone gives `pins` edges repository -> package, `declared`, evidence `sbom` `<path>@<version>`. A package already pinned by the git source (a manifest) or already a git-written package row is left to the git source.
- The `dependencies` graph gives `uses` edges package -> package, only when both ends are components of the same document. The evidence is the same everywhere (`cyclonedx`) because the same pair comes from many SBOMs; the sweep of the `sbom` unit covers them all.
- `services` entries are counted and noted in the run's `excluded`, not stored.

## Edge files

A file of JSON Lines, one edge per line, format version 1. It carries relations that come from elsewhere, such as a runtime service graph exported from OpenTelemetry or Application Map tooling.

```
{"v":1,"from":"azure:0000aaaa/web","to":"azure:0000aaaa/api","type":"uses","evidence":"12 calls per minute","confidence":"inferred","source":"otel"}
```

| Field | Rule |
|---|---|
| `v` | must be `1` |
| `from`, `to` | ids: 1 to 300 characters, starting with a letter, digit, `@` or `_`, no control character, no `\|`, no space at either end, not equal to each other. An id may be the id of a row that is not stored yet; no existence check is made |
| `type` | `uses`, `relates`, `in` or `owns` |
| `confidence` | `inferred` or `declared` (`deterministic` is not accepted: the file is not a proof) |
| `source` | `otel`, `appmap` or `other` |
| `evidence` | optional text, at most 300 characters |

Any other field, a line over 4096 characters, a line that is not a JSON object, or a bad value refuses that line; the refused count and the first five reasons are one open item. At most 20000 edges of each file are read (an open item says so, and nothing is swept). The same `type|from|to` on several lines is one edge: evidence is joined (five at most) and `declared` wins over `inferred`. The row's evidence kind is the `source` and its reference is the evidence text (or `edge_file`). An edge that leaves the files is marked gone, unless any edge file could not be read.

## Open items

`gap` for a file that does not read (with the line of a YAML or edge file problem), `limit` for a cap, `conflict` for an entity declared twice.

## Not done

- Backstage `Location` entities are not followed (a `catalog-info.yaml` is found by name in the tree); `spec.definition` of an API is not read.
- Entities are edge ids only: there is no entity row, so a descriptor's name, type and lifecycle are not stored.
- SPDX SBOMs and CycloneDX XML or protobuf; a CycloneDX `vulnerabilities` section.
- Package-to-package `uses` edges are shared by every SBOM that states them, so they are only marked gone when no SBOM of the run states them any more.
- Telemetry itself: producing the edge file is the exporter's job.
