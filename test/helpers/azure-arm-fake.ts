// A fake read-only ARM client over the recorded acme fixtures (test/fixtures/acme/azure): it answers GETs by path, records every URL, throws
// the errors the real client throws (403 AuthorizationFailed -> forbidden, a missing path -> not_found) and flags any request for a secret path.
import fs from 'node:fs';
import path from 'node:path';
import { AzError } from '../../lib/fetch/az.ts';
import type { AzClient, AzReply } from '../../lib/fetch/az.ts';

const ROOT = path.join(import.meta.dirname, '..', 'fixtures', 'acme', 'azure');
/** The deployment history of two acme apps (field names as the service returned them, values invented); not part of the generated acme fixture. */
const DEPLOYMENTS = path.join(import.meta.dirname, '..', 'fixtures', 'azure-deployments');
export const readFixture = (rel: string): any => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const SECRET = /\/config\/(?:appsettings|connectionstrings|authsettings|publishingcredentials)|\/list(?:keys|secrets|connectionstrings|credentials)|\/vaults\/[^/]+\/(?:secrets|keys)|\/components(?:\/|$|\?)|publishxml|apikeys/i;

export interface FakeArm extends AzClient { urls: string[]; secretRequests: string[]; methods: string[]; }
export interface FakeOpts {
  /** answers by exact path (lower-case, no query) that win over the fixtures: a JSON body, or an Error to throw */
  override?: Record<string, unknown>;
  /** the resource list files by subscription display name (default: acme-prod -> prod.json ...) */
  now?: string;
  /** the answer to a request for activity log events (a JSON body, or an Error to throw); without it the log is empty */
  activity?: (url: URL) => unknown;
}

const reply = (json: unknown): AzReply => ({ status: 200, headers: {}, json });
const err = (code: ConstructorParameters<typeof AzError>[0], status: number, m: string): AzError => new AzError(code, m, status);

export function fakeArm(opts: FakeOpts = {}): FakeArm {
  const subs = readFixture('subscriptions.json').value as Array<{ subscriptionId: string; displayName: string }>;
  const listFile = (displayName: string): string => `resources/${displayName.replace(/^acme-/, '')}.json`;
  const urls: string[] = [], secretRequests: string[] = [], methods: string[] = [];
  async function request(method: string, url: string): Promise<AzReply> {
    methods.push(method); urls.push(url);
    const u = new URL(url), p = u.pathname, lp = p.toLowerCase();
    if (SECRET.test(p + u.search)) { secretRequests.push(url); throw new AzError('secret_path', `blocked: ${p}`); }
    const o = opts.override?.[lp];
    if (o instanceof Error) throw o;
    if (o !== undefined) return reply(o);
    if (/^\/subscriptions\/[^/]+\/providers\/microsoft\.insights\/eventtypes\/management\/values$/.test(lp)) { const a = opts.activity?.(u) ?? { value: [] }; if (a instanceof Error) throw a; return reply(a); }
    let m = /^\/subscriptions\/([^/]+)$/.exec(lp);
    if (m) { const s = subs.find((x) => x.subscriptionId === m![1]); if (!s) throw err('not_found', 404, 'no such subscription'); if (s.displayName === 'acme-classic') throw err('forbidden', 403, 'AuthorizationFailed'); return reply({ subscriptionId: s.subscriptionId, displayName: s.displayName, state: 'Enabled', tenantId: readFixture('subscriptions.json').value[0].tenantId }); }
    m = /^\/subscriptions\/([^/]+)\/resources$/.exec(lp);
    if (m) {
      const s = subs.find((x) => x.subscriptionId === m![1]); if (!s) throw err('not_found', 404, 'no such subscription');
      const f = readFixture(listFile(s.displayName));
      if (f.error) throw err('forbidden', 403, `AuthorizationFailed: ${f.error.message}`);
      return reply(f);
    }
    m = /\/providers\/microsoft\.web\/sites\/([^/]+)(?:\/(config\/web|functions|sourcecontrols\/web))?$/.exec(lp);
    if (m) {
      const name = m[1] as string, file = (): any => { try { return readFixture(`sites/${name}.json`); } catch { throw err('not_found', 404, 'no such site'); } };
      if (m[2] === undefined) return reply(file().site);
      if (m[2] === 'config/web') return reply(file().config);
      if (m[2] === 'functions') return reply(file().functions);
      throw err('not_found', 404, 'no source control');
    }
    m = /\/providers\/microsoft\.web\/sites\/([^/]+)(?:\/slots\/[^/]+)?\/deployments$/.exec(lp);
    if (m) { try { return reply(JSON.parse(fs.readFileSync(path.join(DEPLOYMENTS, `${m[1]}.json`), 'utf8'))); } catch { return reply({ value: [] }); } } // an app without a fixture was never deployed
    m = /\/providers\/microsoft\.web\/sites\/([^/]+)\/providers\/microsoft\.insights\/metrics$/.exec(lp);
    if (m) { try { return reply(readFixture(`metrics/${m[1]}-30d.json`)); } catch { throw err('not_found', 404, 'no metrics'); } }
    throw err('not_found', 404, `no fixture for ${p}`);
  }
  return Object.assign({ request, get: (u: string) => request('GET', u) }, { urls, secretRequests, methods }) as FakeArm;
}
