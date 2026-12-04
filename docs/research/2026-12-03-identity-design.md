# Identity pairing: design note (2026-12-03)

Problem: on a repository whose plan names no people (nugora), `identity propose` and takeover cannot say who the Jira assignees and the git authors are, and the owner has to type the pairs. plangraph must derive the participants itself, privately, on any repository.

## What the code does today (read, not assumed)

| Fact | Where |
|---|---|
| Jira assignees are matched to plan people by id, then name, then first name; with zero plan people nothing matches. | `lib/identity.ts` `matchIdentity` |
| An assignee that matches nobody is printed as `no match` and the owner is told to add the person by hand. Nothing proposes a new person. | `src/commands/identity.ts` |
| Git authors are the sha256 (16 hex) of the lowercased author email, `git:<hash>`. Author names are never read. | `lib/history/parse.ts` `emailRef`, header of `lib/history/git.ts` |
| The identity map is local (`cache/identities.json`, mode 0600), never committed. | `lib/identity.ts` |

## What Atlassian does (docs and developer community, read 2026-12-03)

Jira Cloud hides `emailAddress` by default for every account type, and the REST API returns null whatever the credentials, admins included, unless the user set email visibility to public. `accountId` is the stable identifier. So an email cannot be the pairing key between Jira and git on Cloud. It can be one when Jira returns it (Data Center, or a visible Cloud profile).

## Design

1. **Participants are derived, not typed.** Candidate people are the distinct Jira assignees (by `accountId`, with display name) and the distinct git authors.
2. **Pairing tiers, strongest first, unique matches only:** (a) email hash, when Jira returned an email, compared with the git email hash; (b) normalised full name (case, accents, punctuation, word order); (c) name parts (first and last, both present). A pair that is not unique is listed as ambiguous, never guessed.
3. **Privacy.** Plain emails are never stored and never printed; only the existing hash is kept. Git author names are stored only in the local 0600 cache next to the Jira display names that cache already holds, and are never committed. Tracker and git text is printed fenced and one-line, as today.
4. **Owner experience.** `setup takeover` proposes the people it derived as one confirm question each. Nothing is written to the plan or the identity map without that confirm. Unmatched and ambiguous cases are listed. The report shows the resulting team so a wrong pairing is visible and can be corrected with `record link person`.

## Not decided here

Whether the email hash should become a keyed hash (HMAC with a local random key) instead of the current unsalted sha256: a known email can be confirmed against the hash today. Needs the owner's call because it changes every stored `git:` ref.
