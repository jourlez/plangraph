// The pure insight logic of the history tier (docs/INSIGHT.md): identity resolution, edge confidence, reconciliation, the coverage report and open items.
// Plain functions over plain typed objects: no storage, no I/O, no clock. The history tier's adapters and `maintain` commands call them through this one door.
export * from './identity.ts';
export * from './confidence.ts';
export * from './reconcile.ts';
export * from './coverage.ts';
export * from './openitems.ts';
