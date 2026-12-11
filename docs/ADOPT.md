# Adopting plangraph in another project

Two steps: install the plugin once per machine, then say one plain sentence to Claude Code inside each project. No slash command is needed after the install: the plugin's five skills (`setup`, `plan`, `ask`, `work`, `report`) are all model-invocable, so Claude picks the right one from your sentence.

## 1. Install once per machine

Type these in a Claude Code session (they are slash commands, so you type them yourself):

```
/plugin marketplace add jourlez/plangraph
/plugin install plangraph@plangraph-marketplace
```

Check with `/plugin`: `plangraph` should be enabled with 5 skills. Restart Claude Code. The session-start card is off by default; turn it on with the plugin's `card` option (`auto`). Node 26 or newer must be the `node` on your PATH.

## 2. Say what you want, in the project

Open Claude Code in the project and write a plain sentence. Any of these starts the `setup` skill:

- "Take over this project with plangraph."
- "Start using this plugin here."
- "Bring our Jira backlog under plangraph." (Jira is optional: without a connector the tickets are local `sp:` tickets.)
- "What does plangraph not know about this project yet?"

If you want explicit control, paste this instead:

````text
The plangraph plugin is installed. Set it up for THIS project and report back. Work step by step and stop to ask me before anything marked [ASK].

Rules: never write to Jira, never write or print a credential, never edit another tool's files (.wolf/, superpowers files), and do not touch source code. Everything you create goes in the graph directory (default `.plangraph/`) unless I say otherwise.

1. Detect: run `plangraph setup doctor --integrations` and `plangraph setup doctor`. Tell me what is installed (superpowers, OpenWolf, connectors) and any problem found. If `plangraph` is not found, tell me the plugin is not enabled in this session and stop.
2. Find existing graph data. Check for: an existing graph directory (`.plangraph/` or whatever `.plangraphrc` names), superpowers plan files (docs/superpowers/plans/*.md), a Jira project I use, or nothing. Tell me which you found.
3. Use the `setup` skill to bring that data in:
   - superpowers plans: `plangraph ingest plan <plan.md>` for each plan;
   - Jira: prefer the Atlassian connector for single tickets; for a bulk import tell me what `docs/JIRA.md` in the plugin says to set up (a scoped read-only token in MY shell, never in a file) [ASK]; then `plangraph ingest jira import`;
   - an existing project with history, documents and maybe a tracker: `plangraph setup takeover --no-fetch` first, then report every gap [ASK before it fetches from a tracker];
   - nothing yet: run `plangraph setup init`, and show me the layout in `docs/FORMAT.md` so we can fill it.
4. Build and check: run `plangraph maintain build`, `plangraph check`, `plangraph check --independent`, `plangraph status --blockers`, `plangraph maintain card`. Explain any violation or unplaced ticket in plain words, with the exact `plangraph` command that shows it.
5. Suggest, do not write: `plangraph setup init` prints a three-line snippet for this project's CLAUDE.md that steers Claude to use `plangraph` for plan questions. Show it to me and ask whether to add it [ASK].
6. Commit plan: tell me which files to commit (the text files in the graph directory) and which not (plangraph.sqlite and its journal files are ignored). Do not commit for me.
7. Finish with a 6-line summary: what is installed, where the data lives, current health (tickets, violations, unplaced, blocked), what I should do next, and the three commands I will use most (`plangraph status --blockers`, `plangraph status --ready --person NAME --sprint N`, `plangraph try KEY --find`).

Then wait. From now on, for plan questions use `plangraph` commands, never read the plan files directly.
````

To have Claude do all of this plus the roadmap documents and the Jira setup, with no questions asked, say "run the autopilot" (the `plan` skill in hands-off mode) and give it the written authorization block of [AUTOPILOT.md](AUTOPILOT.md).

## After setup

Ask in plain words and Claude picks the skill:

- "What is blocked?", "who is overloaded in sprint 7?", "where can DEMO-12 go without creating a blocker?" (`ask`)
- "Plan this feature from the requirements document." (`plan`)
- "Work on DEMO-12." or "start the next task." (`work`)
- "Write the status for the client." (`report`)

Claude runs the matching `plangraph` command. Anything that writes your data asks first.
