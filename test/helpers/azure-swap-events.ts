// Activity log events of slot swaps for the tests of the Azure source: the field names, the operation names, the order of the events of one swap and the
// wording of the messages are as the service returned them for 594 swaps read on 2026-12-28 (answers to a request with $select: caller, category, claims,
// correlationId, eventTimestamp, id, operationName, properties, resourceId, status, submissionTimestamp). Every value is invented. Not observed and built
// from the documented shape: a caller that is a user name (every observed caller of a swap was the object id of a service principal).
export const SWAP_SUB = '875e4e61-beb3-4392-a4b7-f207d0a83614';
/** A service principal as the log names it: its object id. */
export const SWAP_PRINCIPAL = '11111111-2222-4333-8444-555555555555';
const SERVICE = 'app-service-platform', REQ = 'Microsoft.Web/sites/slots/slotsswap/action';
type Ev = Record<string, unknown> & { eventTimestamp: string };

/** The ARM id of an app or of one of its slots; the service writes the provider part in capitals on the events it logs itself. */
export const swapArm = (app: string, slot = '', upper = false): string => `/subscriptions/${SWAP_SUB}/resourceGroups/rg-x/${upper ? 'PROVIDERS/MICROSOFT.WEB' : 'providers/Microsoft.Web'}/sites/${app}${slot === '' ? '' : `/slots/${slot}`}`;
let seq = 0;
function ev(corr: string, at: string, op: string, status: string, resourceId: string, caller: string | undefined, properties: Record<string, string>): Ev {
  const claims = caller === undefined ? {} : caller === SERVICE ? { 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/spn': caller } : caller.includes('@') ? { 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn': caller } : { idtyp: 'app', 'http://schemas.microsoft.com/identity/claims/objectidentifier': caller };
  return { ...(caller === undefined ? {} : { caller }), category: { value: 'Administrative', localizedValue: 'Administrative' }, claims, correlationId: corr, eventTimestamp: at, id: `${resourceId}/events/e${++seq}/ticks/1`,
    operationName: { value: op, localizedValue: /slotsswap/i.test(op) ? 'Swap Web App Slots' : op }, properties, resourceId, status: { value: status, localizedValue: status }, submissionTimestamp: at.replace(/\.\d+Z$/, '') };
}
/**
 * The nine events of one swap, oldest first: the request under `corr` (Started, Accepted, and Succeeded or Failed at the end, with the caller), what the
 * service did under the same id (StartSlotWarmup, ApplySlotConfig, EndSlotWarmup, SlotsSwap; their messages name the slots), and the second copy the
 * service logs on the app under another correlation id (`SwapWebSite` Started and Succeeded, no caller). `t0` is when the request started; it ends 64 seconds later.
 */
export function swapEvents(corr: string, t0: string, app: string, source: string, target: string, caller: string, ok = true): Ev[] {
  const at = (s: number): string => new Date(Date.parse(t0) + s * 1000).toISOString().replace('Z', '1234Z'), dep = `${app}__${corr.slice(0, 4)}`, from = swapArm(app, source), own = swapArm(app, source, true);
  const req = { eventCategory: 'Administrative', entity: from, message: REQ, hierarchy: `22222222-0000-4000-8000-000000000002/${SWAP_SUB}` };
  const copy = `c0de${corr.slice(4)}`, msg = { Message: `Source site name:: ${app}(${source})\r\nTarget slot name:: ${target}\r\n` };
  return [
    ev(corr, at(0), REQ, 'Started', from, caller, req),
    ev(copy, at(1), 'SwapWebSite', 'Started', swapArm(app, '', true), undefined, msg),
    ev(corr, at(2), REQ, 'Accepted', from, caller, { statusCode: 'Accepted', serviceRequestId: 'null', ...req }),
    ev(corr, at(3), 'Microsoft.Web/sites/slots/StartSlotWarmup/action', 'Succeeded', own, SERVICE, { Message: `Initial state for slot swap operation is (Source slot: '${source}', DeploymentId:'${dep}') (TargetSlot: '${target}', DeploymentId:'${app}')'. Operation:${copy}` }),
    ev(corr, at(20), 'Microsoft.Web/sites/slots/ApplySlotConfig/action', 'Succeeded', own, SERVICE, { Message: `Applied configuration settings from slot 'Production' to a site with deployment id '${dep}' in slot '${source}'` }),
    ev(corr, at(50), 'Microsoft.Web/sites/slots/EndSlotWarmup/action', 'Succeeded', own, SERVICE, { Message: `Finished warming of site with deploymentId '${dep}'` }),
    ev(corr, at(62), 'Microsoft.Web/sites/slots/SlotsSwap/action', ok ? 'Succeeded' : 'Failed', own, SERVICE, { Message: ok ? `Finished swapping site. New state is (Slot: '${source}', DeploymentId:'${app}'), (Slot: '${target === 'production' ? 'Production' : target}', DeploymentId:'${dep}')'. Operation:${copy}` : `Failed swapping site. Operation:${copy}` }),
    ev(copy, at(63), 'SwapWebSite', ok ? 'Succeeded' : 'Failed', swapArm(app, '', true), undefined, msg),
    ev(corr, at(64), REQ, ok ? 'Succeeded' : 'Failed', from, caller, req),
  ];
}
/** An event that is not a swap: a pipeline reading the settings of a slot (the most frequent event of the sample). */
export const settingsRead = (at: string, app: string, slot: string): Ev => ev(`77777777-0000-4000-8000-${String(Date.parse(at) / 1000).padStart(12, '0')}`, at, 'Microsoft.Web/sites/slots/config/list/action', 'Succeeded', `${swapArm(app, slot)}/config/appsettings`, SWAP_PRINCIPAL, { eventCategory: 'Administrative', entity: `${swapArm(app, slot)}/config/appsettings`, message: 'Microsoft.Web/sites/slots/config/list/action' });
/** Newest first, as the service answers. */
export const newestFirst = (events: Ev[]): Ev[] => [...events].sort((a, b) => (a.eventTimestamp < b.eventTimestamp ? 1 : a.eventTimestamp > b.eventTimestamp ? -1 : 0));
