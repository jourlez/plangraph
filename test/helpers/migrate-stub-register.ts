// A preload for a child `plangraph` process (node --import): it redirects lib/migrate/run.ts to migrate-stub-run.ts, so the output of `maintain migrate`
// can be tested for reports the empty step registry never produces. The scenario comes from PG_MIGRATE_STUB (JSON).
import { registerHooks } from 'node:module';

const stub = new URL('./migrate-stub-run.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    return r.url.endsWith('/lib/migrate/run.ts') ? { ...r, url: stub } : r;
  },
});
