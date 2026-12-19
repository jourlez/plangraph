// Stands in for lib/migrate/run.ts in a child process: an error class with the same shape, and a migrateGraph that answers what PG_MIGRATE_STUB says.
// It never imports the real module, so the coverage of lib/migrate/run.ts comes only from the tests that run it for real.
import { FormatError } from '../../lib/store.ts';

export class MigrateError extends Error {
  declare code: string;
  constructor(code: string, msg: string) { super(msg); this.code = code; }
}
export async function migrateGraph(dir: string): Promise<unknown> {
  const s = JSON.parse(process.env.PG_MIGRATE_STUB ?? '{}') as { code?: string; format?: boolean; other?: boolean; report?: unknown };
  if (s.code) throw new MigrateError(s.code, `stub refusal ${s.code}`);
  if (s.format) throw new FormatError('BAD_FORMAT', `${dir}/format.json: damaged`);
  if (s.other) throw new Error('stub crash');
  return s.report;
}
export async function restoreGraph(): Promise<unknown> {
  const s = JSON.parse(process.env.PG_MIGRATE_STUB ?? '{}') as { code?: string; report?: unknown };
  if (s.code) throw new MigrateError(s.code, `stub refusal ${s.code}`);
  return s.report;
}
