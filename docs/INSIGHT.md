# Insight logic of the history tier

Five small modules under `lib/insight/`, exported through `lib/insight/index.ts`. They are pure: plain typed objects in, plain typed objects out, no storage, no I/O, no clock (every time is an argument). The history tier's adapters and maintenance commands call them. This page states every rule exactly so a maintainer can audit the code against it; when a rule changes, change this page and the tests in the same commit.

| Module | What it does |
|---|---|
| `share.ts` | The `check` warning for a person who holds a large part of the names or commits. |
| `identity.ts` | People: merges git authors, tracker users and directory accounts into `person` rows, with the class and evidence of every merge. |
| `confidence.ts` | Edge confidence (`inferred`, `deterministic`, `declared`) with history, automatic promotion and demotion, human confirmation. |
| `reconcile.ts` | Compares a load with what the source reports, minus known exclusions. |
| `coverage.ts` | The coverage model and its deterministic markdown (`docs/plangraph/coverage.md`). |
| `openitems.ts` | Deterministic open item ids and the merge of found and recorded open items. |

## Identity (`identity.ts`)

`resolveIdentities(observations, overrides, config)` returns `{ persons, openItems }`.

**Identities.** An observation is `{system: git|tracker|directory, name, email?, login?, id?, commits?, bot?}`. Observations with the same `system:anchor` are one identity, where the anchor is the first present of id, login, email, name (lower case). Names are collected as aliases, commit counts add up. A name that is empty, `undefined`, `null`, `unknown`, `n/a` or `none` is no name; an email without exactly one `@` is no email. An identity left with no name, email, login or id is dropped, and one `gap` open item per system (`identity-unusable:<system>`) counts them.

**Classes of a merge, strongest first (the order in which merges are tried):**

1. `declared`: a human override `merge: [[a, b]]`. Evidence `override`.
2. `deterministic`, evidence in this order: `same_email` (equal email, any domain), `same_login` (equal login, any system), `email_local_part` (equal local part, after removing `+tag`, where both domains are in `config.domains`). Local parts in `genericLocalParts` (default: admin, info, support, noreply, no-reply, donotreply, root, team, hello, git, github) never identify anyone and are skipped for every email rule.
3. `inferred`, also listed as an open item:
   - `name_match`: the names agree (`namesAgree`). Case, accents and parenthesized text are removed; `Last, First` is read as `First Last`; word order and single-letter middle initials are ignored; nicknames map to one canonical first name from a small explicit table (`DEFAULT_NICKNAMES`, replaceable); `A. Torres` agrees with every name that starts with that initial and has the same surname. The initial must come before the surname (`Torres A` does not agree), and a role word (admin, agent, ai, architect, bot, build, dev, developer, lane, qa, service, team, test, user) is never read as that surname. A single word never agrees, nor does a name in which a word is a number (`Developer 6`, `AI Dev 1`): it says a role or a seat, not who. `Ana Torres` does not agree with `Ana Maria Torres`.
   - `email_initial_surname`: an identity with no full name of its own (fewer than two words) has an email on one of `config.domains` whose local part is the first initial plus a surname of another identity's name (`dnovak` and `Dara Novak`).

**Logins.** `same_login` is the only rule that joins identities by login, and it needs the very same login (case apart) on both sides. A GitHub pull request or review gives a login and no name or email, so such an identity stays a person of its own until another system shows that login, or an `identity.merge` override names both (docs/sources/GITHUB.md).

**Which names may link an identity.** A person name is one written as people write it: two words or more with a space or comma between them, or an initial before a surname; labels with a number and addresses are not. An identity with person names is linked by those only, never by its handles. When two of its person names are not variants of one name (they do not agree, and the words of the shorter are not all, or do not all begin, words of the longer: `Ana Torres`, `Ana Vega Torres`, `Alex Novak`, `Alexander Novak`), the identity carries more than one person or a role mailbox: neither `name_match` nor `email_initial_surname` links anyone to it, and it is listed as `identity-mixed:<key>` unless it is a bot or an override names it. Deterministic and declared merges still apply. Commit counts are not kept between runs, so no name is treated as the main one by weight.

**Checks before any merge** (a merge joins two groups, so the checks are over every member of both):

- keepSeparate: if any member of one group and any member of the other are a keepSeparate pair, the merge is refused. This holds through chains.
- external: an identity marked external merges only with another external identity and only `declared` or `deterministic`. Never inferred, never with a non-external.
- bots: a bot merges only with a bot (`declared` merges are exempt from this check, not from the two above).
- A refused `declared` or `deterministic` merge becomes a `conflict` open item (`identity-conflict:<a>~<b>`). A refused `inferred` merge is silent, because a human already ruled.
- A candidate whose two identities are already in one group is skipped and not recorded; a person's `merges` lists only the merges that joined groups.

**Bots and external.** An identity is a bot when its observation says `bot: true`, when it is listed in `overrides.bot`, or when its name, login or email local part matches a pattern (`DEFAULT_BOT_PATTERNS`, replaceable, tested case-insensitively; each pattern must pass `lib/regexsafe.ts` or the call throws). A person is a bot only when all its identities are; the same for external (`overrides.external`). A bot or external person has `ownership: false` and must never be counted as an owner.

**References in overrides.** Each entry in `merge`, `keepSeparate`, `external`, `bot` is matched without case against an identity key (`git:ana@x.example`), email, login, id or name. A reference matching several identities means all of them. A reference matching none gives a `gap` item (`override:<list>:<reference>`).

**Bounded work.** Candidates come from buckets (same email, same login, same local part, name keys). A bucket of more than 50 identities is chained instead of compared pairwise and reported as a `limit` item.

**Person row.** `id` is the slug of the display name (accents removed, non-alphanumerics to `-`); two different persons with the same slug get `-2`, `-3` in order of their first identity key. The display name is the lowest tracker name when the person has a tracker identity, otherwise the name with most commits (ties: alphabetical). `aliases` are the other names; `identifiers` are `{system, id_kind: email|login|id, value}` sorted; `refs` are the identity keys; `commits` is the total; `merges` are `{a, b, class, evidence}` sorted.

**Privacy.** The output contains emails, logins and ids (in `identifiers`, `refs`, merge keys and open item text). The caller applies the organization's `identity.store_identifiers` policy before anything is stored.

**Determinism.** Input order never changes the output; there is no clock.

### Open items from identity

| class | subject | when |
|---|---|---|
| `unverified` | `identity-merge:<a>~<b>` | every applied inferred merge; needs `human confirmation` |
| `unverified` | `identity-mixed:<key>` | an identity whose names look like more than one person |
| `conflict` | `identity-conflict:<a>~<b>` | a declared or deterministic merge refused |
| `gap` | `identity-unusable:<system>`, `override:<list>:<ref>` | see above |
| `limit` | `identity-bucket:<evidence>:<key>` | bucket over 50 |

**Share warning.** `plangraph check` prints `warning: PERSON_SHARE` (it does not change the exit code) for a person, bots aside, who holds more than `identity.max_share` (default 0.25) of the commits in the contributor lists of the repository rows, or of the names of the person rows (only from 8 names). Nothing is said with fewer than 10 people.

**After a change to these rules** rows still name the old person until the sources are read again: run `plangraph ingest source all` (it regroups), then `plangraph ingest source all --full` (it rewrites the rows of a person that was split).

## Confidence (`confidence.ts`)

An `Edge` is `{type, from, to, evidence[], confidence, confidence_history[], confirmed_by?, confirmed_at?}`; evidence is `{kind, ref, weight?}`. Classes order: `inferred` < `deterministic` < `declared`. A new edge (`newEdge`) is `inferred` with no history.

**Independence families.** Two evidence of one family count once.

| family | kinds |
|---|---|
| `git-activity` | `commit_key`, `pr_link`, `branch_name` |
| `deployment` | `function_names`, `pipeline_target`, `resource_tag` |
| `naming` | `name_match` |
| `declared` | `declared` |
| `human` | `human` |
| `kind:<kind>` | any other kind is its own family |

**Target class from evidence (`targetConfidence`).** `declared` if any evidence has kind `declared` (the source says so); else `deterministic` if at least two families are present among the other evidence; else `inferred`.

**`evaluate(edge, at)`.**

- If `confirmed_by` is set the class is `declared` and no evidence rule can lower it. If it was not `declared`, one entry is appended with `by: 'human'`.
- Otherwise the class becomes the target. Higher is a promotion, lower a demotion, equal changes nothing.
- Each change appends `{at, from, to, reason, evidence_refs, by: 'auto'}` (evidence refs are `<kind>:<ref>`). Reasons: `the source declares it`; `two independent evidence kinds agree (<families>)`; `evidence lost` (or `confirmation revoked`). A promotion lists the evidence that justifies the new class; a demotion lists the refs named by the previous entry that are no longer present.
- Evidence is kept sorted by kind then ref. The result is a copy; the input is never changed. Evaluating an unchanged edge again, at any later time, returns an equal edge: the rules are idempotent.
- History is in time order: appending an entry older than the last one throws.

`addEvidence` replaces evidence with the same kind and ref (weight updates) and evaluates. `removeEvidence` removes and evaluates. `confirmEdge(edge, who, at)` sets `confirmed_by`, `confirmed_at`; `revokeConfirmation` clears them and evaluates (so a demotion `declared` to the evidence class is recorded with reason `confirmation revoked`). A confirmation of an edge already `declared` by its source adds no history entry.

Promotion moves up to the class the evidence supports, not one step at a time: a declaration on an `inferred` edge goes to `declared` directly, because the source's declaration is itself the evidence.

## Reconciliation (`reconcile.ts`)

`reconcile(loaded, expected, exclusions)`; `loaded` and `expected` are each a count or a list of keys. `exclusions` are data: `{key, reason}` for one item, or `{count, reason}` for items not named. Every exclusion needs a reason.

- Two key lists: effective expected = expected minus excluded keys. `missing` = effective expected not loaded; `extra` = loaded not in effective expected. `ok` only when both are empty. A key that is excluded and loaded anyway is `extra` (an exclusion can never hide data) and gets its own message. An exclusion not in expected is `unusedExclusions` in `reconcileSets` and never fails the load.
- A count on either side: only counts are compared. `ok` only when loaded equals expected minus the number of exclusions (a keyed exclusion counts 1, a counted one its `count`). The message does the arithmetic and says the keys are unknown.
- Messages are precise sentences; lists in messages are cut at 10 keys with `and N more`; the result lists are whole, in natural order (`ACME-9` before `ACME-10`). `unexplained` = missing plus extra.

## Coverage (`coverage.ts`)

`buildCoverage(runs, counts, openItems)` returns the model; `renderCoverageMarkdown(model)` returns the report. One line per source from its latest run (greatest `finished`, then greatest id). Status: `failed` if the run has errors or its reconciliation is not ok; `ok` if it has an ok reconciliation and no errors; otherwise `not checked`. Exclusions come from those latest runs. Only open items are listed: access items under "Unreachable", then unverified, conflicts, gaps, limits, each with its subject, opened date and the exact need. Sections are in fixed order, rows sorted, one trailing newline, no timestamp of its own (`As of` is the latest `finished`). Table cells escape `|` and flatten newlines. A golden text is stored in `test/fixtures/insight/coverage.md`; regenerate it by running the coverage test with `UPDATE_GOLDEN=1` and review the diff.

## Open items (`openitems.ts`)

Classes: `access`, `unverified`, `conflict`, `gap`, `limit` (the order a report lists them). `openItemId(class, subject)` is `oi-<class>-<first 12 hex of sha256 of class, NUL, subject>`.

`mergeOpenItems(existing, found, at, {covers})`, result sorted by class then subject:

- found twice with the same class and subject: the last wins.
- found and open on record: `opened` and `owner` stay; `text` and `needs` are updated.
- found and closed on record: reopened, `opened` = `at`, closed fields cleared, owner kept.
- not on record: opened at `at`.
- open on record, not found, and `covers(item)` true (default always): closed with reason `resolved`, `closed_at` = `at`. Pass `covers` when a run looked at only some sources, so items about other sources stay open.
- closed on record, not found: unchanged.

## Not covered here

Storage in the history tier and the edge builders that turn commits, pull requests and settings into evidence belong to the callers; these modules have no knowledge of them. `plangraph ingest source` (docs/sources/INGEST.md) is the caller that stores the open items, runs the identity pass, reconciles each source run and writes `docs/plangraph/coverage.md`.
