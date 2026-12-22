# Seeing the plan: `plangraph graph --html`

`plangraph graph --html > plan.html` writes the whole plan as one page. Open it in a browser. It needs no network, no font and no library, and it never writes to the plan or to a tracker.

## Views

- **Graph** (default). Every task is a node and every dependency a line, drawn on a canvas. Linked tasks pull together, tasks of one epic gather, and the tasks with the most links are the biggest nodes and carry their key. Status is the node's colour and mark. Click a node and everything else fades: what it needs is a solid line, what needs it a dashed line. Tasks with no link at all sit in a grid of their own below, with a count and how many of them are epic parent tasks (a parent owns its children through the epic, not through a link). A task with no link is a gap in the plan more often than a truly independent task: see the unlinked-task list a plan owner can export with the Table view. The layout is the same on every open (it starts from a fixed spiral and uses no random number).
- **Sprint board**. Sprints are columns and people are lanes, so a cell holds one person's tasks of one sprint. Each task is a node: its size is its points and its status is a colour and a mark (done: check, in progress: half circle, ready: triangle, blocked: cross, waiting: dot). Click a task to draw what it needs (solid line) and what needs it (dashed line) and to see its owner, points, sprint and blockers in the side panel. Every other task fades.
- **Load by person and sprint.** One bar per person per sprint: points against the cap (dashed line) and the minimum (solid line). Finished work is hatched. A cell over the cap has a red outline and a triangle up; a cell under the minimum inside the planned window (`first_sprint` to `end_sprint`) has a dashed outline and a triangle down. The board always counts the whole plan.
- **Epics.** One node per epic, sized by points, with a ring for the finished share, in the column of the sprint where most of its points sit. Lines join epics that depend on each other; the 40 heaviest are drawn, and a click on an epic draws all of its own.
- **Table.** The same tasks as rows, each focusable with the keyboard. This is the text alternative of the drawings.

## Controls

Search by key or title (Enter selects the first match). Filter by epic, person, sprint and status. Focus the neighbourhood of the selected task, collapse one epic or all epics into one node per cell, show the links that hand work from one person to another (up to 800). Drag to pan, wheel to zoom, Fit to see everything. Light and dark follow the system and can be switched. The address can carry the first view: `#graph`, `#net` (the Sprint board), `#load`, `#epics`, `#table`, `#dark`, `#collapse`, `#task=KEY`.

## What is in the file

One HTML file with the plan as JSON inside a `<script type="application/json">` block, plus one script and one stylesheet. The Content-Security-Policy allows only those two by hash and nothing from the network. Ticket text is data: it is shortened, escaped in the JSON (`<`, `>`, `&` and the two line separators) and shown with `textContent`, never as markup. The same plan always gives the same bytes: tasks, links, people and epics are sorted and there is no timestamp.

A plan of 1,765 tasks and 7,020 links gives a file of about 400 kilobytes, built in under a second.

## Layout

The Graph layout is a force simulation with a Barnes-Hut quadtree (`lib/graph/viz-force.ts`, 300 steps, about half a second for 1,765 tasks and 7,020 links). The Sprint board is laid out from the schedule: a sprint is a column and an owner is a lane (`lib/graph/viz-layout.ts`). Inside a cell the tasks wrap into rows grouped by epic, then ordered by two sweeps of the mean row of their neighbours; a column whose fullest cell would pass 20 rows grows wider. Colour carries status only. Person colours appear on the load board, in the order of the sorted names, the first eight categorical slots of the validated palette; a ninth person is grey.

## Limits

The picture is checked by eye, not by a test: the tests cover the data, the layout, the escaping, the policy and the determinism. Edges are not drawn for the whole plan, because 7,000 lines are not readable. There is no critical path, because tasks carry no durations.
