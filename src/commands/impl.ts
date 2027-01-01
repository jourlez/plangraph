// The command implementations, one group per file. Keys that are public command names (flow claim, docs build, setup init, ...) are 1:1 with surface.ts.
// The other keys (ticket, ready, neighbors, chain, context, map, blockers, findings, sprint, person, rules, open-items, identity, check, verify, stale, sync,
// forecast, simulate, whatif, doctor, integrations, units, bundle, repo, docs, flow, graph, ingest, explain) are implementation names, not commands:
// the public commands are defined in src/commands/surface.ts, which builds them on top of these.
import type { CommandMap } from '../registry.ts';
import { commands as queries } from './queries.ts';
import { commands as plan } from './plan.ts';
import { commands as audit } from './audit.ts';
import { commands as openItems } from './openitems.ts';
import { commands as analysis } from './analysis.ts';
import { commands as integrations } from './integrations.ts';
import { commands as report } from './report.ts';
import { commands as explain } from './explain.ts';
import { commands as repo } from './repo.ts';
import { commands as graph } from './graph.ts';
import { commands as importObs } from './import.ts';
import { commands as sync } from './sync.ts';
import { commands as fmt } from './fmt.ts';
import { commands as scrub } from './scrub.ts';
import { commands as resolve } from './resolve.ts';
import { commands as compact } from './compact.ts';
import { commands as docs } from './docs.ts';
import { commands as docsBuild } from './docs-build.ts';
import { commands as ingest } from './ingest.ts';
import { commands as syncFetch } from './sync-fetch.ts';
import { commands as trust } from './trust.ts';
import { commands as connect } from './connect.ts';
import { commands as identity } from './identity.ts';
import { commands as identityMap } from './identity-map.ts';
import { commands as flow } from './flow.ts';
import { commands as flowClaim } from './flow-claim.ts';
import { commands as flowProgress } from './flow-progress.ts';
import { commands as flowDone } from './flow-done.ts';
import { commands as flowLink } from './flow-link.ts';
import { commands as verdictIo } from './verdict-io.ts';
import { commands as map } from './map.ts';
import { commands as context } from './context.ts';
import { commands as refresh } from './refresh.ts';
import { commands as hookPrompt } from './hook-prompt.ts';
import { commands as consent } from './consent.ts';
import { commands as githooksInstall } from './githooks-install.ts';
import { commands as commitKey } from './commit-key.ts';
import { commands as takeover } from './takeover.ts';
import { commands as uninstall } from './uninstall.ts';
import { commands as scheduleTracker } from './schedule-tracker.ts';
import { commands as trackerAdopt } from './tracker-adopt.ts';
import { commands as ingestInfra } from './ingest-infra.ts';
import { commands as checkAudit } from './check-audit.ts';
import { commands as trackerWrite } from './tracker-write.ts';
import { commands as historyDerive } from './history-derive.ts';
import { commands as velocity } from './velocity.ts';

const GROUPS = Object.freeze({ velocity, queries, plan, audit, openItems, analysis, integrations, report, explain, repo, graph, importObs, sync, fmt, scrub, resolve, compact, docs, docsBuild, ingest, verdictIo, syncFetch, trust, connect, identity, identityMap, flow, flowClaim, flowProgress, flowDone, flowLink, map, context, refresh, hookPrompt, consent, githooksInstall, commitKey, takeover, uninstall, scheduleTracker, trackerAdopt, ingestInfra, checkAudit, trackerWrite, historyDerive });
export const IMPL: CommandMap = Object.freeze(Object.assign(Object.create(null), ...Object.values(GROUPS)));
