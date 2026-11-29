# What if we move or reassign this ticket

This skill never applies a change.

Propose, the owner confirms, and the plan skill applies. In this order:

1. Read the ticket first with `plangraph ticket KEY`, and `plangraph status --person "Name"` and `plangraph status --sprint N` for the target.
2. Propose the exact dry run to the owner in one sentence, then run `plangraph try KEY --to "Name" --sprint N`. Use only the flags the owner asked about (`--earlier`, `--slip`, `--owner-change`, `--strict`). The dry run changes nothing.
3. Report in full sentences: every rule the move would break, each with its fix, what improves and what the owner must decide.
4. If the owner agrees, hand over to the `plan` skill, which applies it with `plangraph record repair` after a clear yes: the same arguments for the `--to`, `--sprint`, `--earlier`, `--slip`, `--owner-change` and `--strict` forms, or the printed `plangraph record repair` line for a `--find` slot or a `--relieve` move (`record repair` has no `--find` or `--relieve`). Never run `plangraph record repair` from this skill, never edit the schedule by hand.

To relieve an overloaded person in a sprint, run ONE command, `plangraph try --relieve "Name" --sprint N` (add `--earlier` or `--owner-change` only if the owner allows them): it prints the smallest valid set of moves, each with its dry-run command, or `NO RELIEF` with the reasons. To find where a ticket can go, run ONE command, `plangraph try KEY --find`: it tries every slot on a copy and prints how many are valid with the best five (fewest sprints of slip, the same owner first, the lightest cell), or the reasons when none is valid. Never loop `plangraph try KEY --to ... --sprint ...` over people and sprints. If `plangraph try` cannot run, say so and stop.

