// The history queries (docs/QUERY.md): pure functions over an open index (`openIndex` of src/db.ts, read-only). No command, no output, no writes.
//   find      one text across every kind, ranked: exact id or key, key prefix, title, body
//   trace     the neighbourhood of an id in the edge table, with confidence class, evidence and gone marks
//   impact    where a change reaches downstream and what feeds it upstream
//   ticket    one ticket with its detail and every commit, pull request, repo, pipeline, resource and document linked to it
//   repoView  one repo with packages, pipelines, deployments and the tickets its commits reference
//   deployment, select, coverage  the evidence that a repo is deployed as an app, a filtered list of one kind, what the index holds and could not read
export { find } from './query-find.ts';
/** @public */
export type { FindHit, FindOptions, Found, Rank } from './query-find.ts';
export { trace } from './query-trace.ts';
/** @public */
export type { Direction, Trace, TraceEdge, TraceNode, TraceOptions } from './query-trace.ts';
export { impact } from './query-impact.ts';
/** @public */
export type { Impact, ImpactHop, ImpactNode, ImpactOptions, Side } from './query-impact.ts';
export { coverage, deployment, repoView, select, ticket } from './query-views.ts';
/** @public */
export type { Coverage, Deployment, DeploymentEvidence, EvidenceClass, RepoView, SelectOptions, Ticket, TicketCommit, TicketDoc, TicketPr } from './query-views.ts';
export { QueryError } from './query-core.ts';
/** @public */
export type { Confidence, Db, EdgeInfo, NodeInfo } from './query-core.ts';
