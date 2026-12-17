// Stands in for lib/migrate/run.ts in a child process: the real error class, and a migrateGraph that answers what PG_MIGRATE_STUB says.
// @ts-expect-error the `?real` query keeps the redirect hook from sending this import back to the stub
import * as real from '../../lib/migrate/run.ts?real';
import { FormatError } from '../../lib/store.ts';

export const MigrateError = real.MigrateError;
export const sourceFiles = real.sourceFiles;
export async function migrateGraph(dir: string): Promise<unknown> {
  const s = JSON.parse(process.env.PG_MIGRATE_STUB ?? '{}') as { code?: string; format?: boolean; other?: boolean; report?: unknown };
  if (s.code) throw new real.MigrateError(s.code as never, `stub refusal ${s.code}`);
  if (s.format) throw new FormatError('BAD_FORMAT', `${dir}/format.json: damaged`);
  if (s.other) throw new Error('stub crash');
  return s.report;
}
