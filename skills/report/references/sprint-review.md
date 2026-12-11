# Sprint review: what was committed, what was done, what moves on

Run each plangraph command as its own plain command in the session's directory. Nothing here is sent or published without the owner's yes, and nothing here writes to Jira.

1. Read the sprint: `plangraph status --sprint current --review` (or `--sprint N` for an earlier one). It prints committed, done, the say/do ratio, work added after the sprint started, and what carries over with its keys, each with the person's share. `committed unknown` means no schedule version existed before the sprint began and the tracker gave no start scope: say exactly that, and never replace it with the done figure.
2. See what changed during the sprint: `plangraph status --changes --since DATE`, where DATE is the sprint's start date in ISO form (`YYYY-MM-DD`). Without a tracker the owner gives the dates and `plangraph record sprint N --start DATE --end DATE` stores them after a yes.
3. Say when the rest finishes: `plangraph forecast`. A range labelled `LOW-CONFIDENCE` is an answer with that label, not a date; REFUSED (exit 4) means there is no history to forecast from, so give no date.
4. Carried-over tickets are free to move into the next sprint. If the owner wants the next sprints re-planned, use the `plan` skill and its `references/scope-change.md`.
5. Offer the client page: `plangraph docs report --audience client --out DIR` writes one page (Summary, Timeline, Done since last report, Next, Scope changes, Decisions needed) with no ticket keys. Read it as the client would before you offer it, and send nothing.
6. Close the sprint in the plan after the owner's yes: `plangraph record history --write` stores committed beside planned and done for every closed sprint. With no tracker, mark the sprint with `plangraph record sprint N --state closed`.

Write the review in full sentences: what was committed, what was done, what was added, what carries over, and what the owner must decide next.
