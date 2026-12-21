# Plan visualisation: what the standards and the research say, and the design that follows

Question: plangraph prints one task's neighbourhood as text (`graph KEY --format mermaid|dot`) and nothing shows a whole plan. What should a native overview show, how should it be drawn, and what has to hold for it to be readable and accessible? This note records the findings and the design they lead to. Sources are listed at the end; where a claim rests on a secondary source it says so.

## Findings

1. **Two forms, two jobs.** Project-management texts separate the network diagram from the Gantt chart. The network diagram (activity-on-node, the form the PMBOK Guide 6th edition uses; boxes joined by precedence relationships) is where the logic lives and where the longest path (critical path) is found. The Gantt chart is the reporting form; one source warns it cannot be used for control unless the network logic is behind it. Resource leveling is listed with the schedule network analysis techniques. A plan overview therefore needs both a dependency view and a view of load per person over time. (Textbook sources; the PMBOK text itself was not read.)
2. **Layered layout is the established way to draw a dependency DAG.** Layered (Sugiyama-style) drawing puts nodes in ranks with edges pointing one way; the steps are cycle removal, rank assignment, ordering inside ranks to reduce crossings, and coordinate assignment. Crossing minimisation and edge reversal are NP-hard, so every implementation is a heuristic (Wikipedia, d3-dag, Graphviz dot). Libraries exist (d3-dag, dagre, ELK), but plangraph has no runtime dependencies and a plan already carries the hard part: **the schedule is the rank assignment** (a sprint is a rank, the graph is already acyclic by the loop check), so only the ordering step (barycentre or median sweeps) and coordinates remain. That is small enough to write and test inside plangraph.
3. **A whole plan is a hairball.** A survey of graph-visualisation user studies found 126 of 152 studies used graphs under 1,000 edges; evidence at larger sizes is thin (arXiv 1809.00270). A real plan has thousands (7,022 dependencies over 1,700 tasks in the project this was written for). Edge bundling (Holten) and image-based bundling (Telea and Ersoy) reduce clutter but scalability is their limit; hierarchical simplification with an adjustable cut is the closest match to progressive disclosure. Alternatives that change the representation (BioFabric, adjacency matrices) exist. Design consequence: do not draw all edges by default.
4. **Colour has a budget.** The data-visualisation rules adopted here (categorical hues in a fixed order, at most 8, never cycled; colour follows the entity; status colours reserved with an icon and label; one validated palette checked by the runnable validator) rule out colouring 59 epics by hue. Colour should carry a small categorical (person, or finished/open/blocked), position and labels carry the epic.
5. **Accessibility has no standard for complex graphs.** Neo4j states there is no standardised framework for complex interactive graphs and that WCAG was not written for graph visualisation. Practical guidance (Cambridge Intelligence, Oracle's graph toolkit report): keyboard navigation of the graph, a text alternative, never colour alone, and hide a graph that cannot be navigated from assistive technology rather than trap the user in it. Design consequence: ship a table alternative and keyboard focus on every task.

## Design

`plangraph graph --html [--epic ID] [--out FILE]` writes one self-contained HTML file (no network, no external script or font, a restrictive CSP) from the current index. Read-only. Three linked views on one page:

- **Load by person and sprint** (the resource histogram): points per person per sprint against the cap, the window from `min_per_sprint` to cap plus the allowed margin shown, finished work hatched, not only coloured.
- **Epic network** (default): one node per plan epic sized by points, edges between epics weighted by the number of dependencies, columns by the sprint where most of its points sit. Aggregated, so it never reaches hairball size.
- **Task network** for one epic (`--epic` or a click): tasks in sprint columns and person lanes (the layering is the schedule), ordering inside a cell by barycentre sweeps, edges drawn only for the selected task (its needs one colour, what needs it another) plus handoffs between people as a toggle. A table of the same tasks (key, title, owner, sprint, points, needs) sits beside it and is the text alternative; every task is a keyboard-focusable row.

Encodings: colour = person (four to eight hues, validated), hatch = finished, outline = blocked or reopened, size = points. Epic identity is a label and a position, never a hue.

Not in the first version: edge bundling, critical-path highlighting (needs durations the plan does not carry), export to image. The layout code is a pure function in `lib/` (rank = sprint, ordering, coordinates) with tests for crossings reduction and determinism (same plan, same drawing).

## Sources

- Layered graph drawing (Sugiyama scheme): https://wikipedia.com/wiki/Sugiyama_scheme
- d3-dag, layered DAG layouts, dagre-compatible API: https://erikbrinkman.github.io/d3-dag/
- Precedence diagramming and critical path (course texts quoting PMBOK 6th): https://pressbooks.ulib.csuohio.edu/projectmanagement2ndedition/chapter/7-4-creating-an-activity-network-diagram/ , https://support.sas.com/documentation/cdl/en/orpmug/65559/HTML/default/orpmug_appgloss_sect080.htm
- Survey of empirical studies on graph visualisation (arXiv 1809.00270): https://arxiv.org/pdf/1809.00270
- Hierarchical edge bundles (Holten, InfoVis 2006) and image-based bundling (Telea, Ersoy, EuroVis 2010): https://webspace.science.uu.nl/~telea001/uploads/PAPERS/EuroVis10/paper.pdf
- Grooming the hairball (Schulz, Hurter): https://cs.au.dk/~hjschulz/pdfs/tutorial2013.pdf ; BioFabric: https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3574047/
- Accessibility of graph visualisation: https://neo4j.com/blog/graph-database/how-to-make-graphs-accessible/ , https://cambridge-intelligence.com/build-accessible-data-visualization-apps-with-keylines/
