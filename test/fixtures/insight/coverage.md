# Coverage

As of: 2026-06-15T00:40:00Z

## Counts per kind and source

| Kind | Source | Rows | As of |
| --- | --- | --- | --- |
| commit | git:acme-api | 38 | 2026-06-15 |
| person | identity | 7 | 2026-06-15 |
| repo | azure-devops:acme | 3 | 2026-06-15 |
| work_item | jira:acme | 41 | 2026-06-15 |
| work_item | jira:web | 20 | 2026-06-15 |

## Sources

| Source | Latest run | Finished | Mode | Status | Source reports | Loaded | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| azure-devops:acme | run-2 | 2026-06-15T00:20:00Z | full | ok | 4 | 3 | 0 |
| azure:archive | run-4 | 2026-06-15T00:30:00Z | full | failed |  |  | 1 |
| git:acme-api | run-5 | 2026-06-15T00:40:00Z | full | failed | 40 | 38 | 0 |
| jira:acme | run-3 | 2026-06-15T00:10:00Z | full | ok | 62 | 61 | 0 |

## Exclusions

| Source | Key | Items | Reason |
| --- | --- | --- | --- |
| azure-devops:acme | acme-old-portal | 1 | repository is disabled |
| jira:acme | ACME-17 | 1 | moved to WEB-20 |

## Unreachable (access needed)

- `azure:archive` (opened 2026-06-15): Subscription "archive" cannot be read (AuthorizationFailed). Needs: Reader role on subscription archive for the plangraph service principal.
- `entra:help` (opened 2026-06-15): Directory "help" was not read. Needs: Application.Read.All on the help directory.

## Unverified (confirmation needed)

- `identity-merge:git:atorres@acme-mail.example~tracker:acme-acct-0001` (opened 2026-06-15): Ana Torres and Ana M. Torres were treated as one person because their names agree. Needs: human confirmation.

## Conflicts

- `identity-conflict:a~b` (opened 2026-06-15): a link was refused | an override keeps them apart. Needs: a human decision.

## Gaps

- `identity-unusable:git` (opened 2026-06-15): 1 identity (2 commits) in git had no usable name. Needs: a human decision to ignore them.

## Limits

- `jira:ACME-30` (opened 2026-06-15): ACME-30 shows 100 of 130 history entries. Needs: the tracker's own history endpoint.
