// Loaded with `node --import test/helpers/fake-jira-preload.ts src/entry.js ...` in the end-to-end test (test/e2e-real-project.test.ts): replaces
// globalThis.fetch with a Jira Cloud stand-in, so the real CLI runs its real client, allowlist, credentials and paging against generated data and
// never touches the network. The data is a JSON file named by E2E_FAKE_JIRA: { fields, issues, pageSize?, log? }. A request for any other host is
// refused (a test must never reach the network). Every request is appended to the file named by E2E_FAKE_JIRA_LOG, one JSON line each.
import fs from 'node:fs';

interface Data { fields: unknown[]; issues: Array<{ key: string; fields: Record<string, unknown> }>; }
const file = process.env.E2E_FAKE_JIRA, logFile = process.env.E2E_FAKE_JIRA_LOG;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
if (file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Data;
  const page = (n: number): number => (n > 0 ? n : 100);
  globalThis.fetch = (async (input: unknown, init: { method?: string; body?: unknown } = {}): Promise<Response> => {
    const url = new URL(String(input)), method = String(init.method ?? 'GET');
    if (!url.hostname.endsWith('.atlassian.net')) throw new Error(`fake jira: refused a request to ${url.hostname}`);
    const body = typeof init.body === 'string' && init.body ? (JSON.parse(init.body) as { jql?: string; fields?: string[]; maxResults?: number; nextPageToken?: string }) : {};
    if (logFile) fs.appendFileSync(logFile, `${JSON.stringify({ method, path: url.pathname, jql: body.jql ?? null, fields: body.fields ?? null })}\n`);
    if (url.pathname === '/rest/api/3/myself') return json(200, { accountId: 'acct-e2e', timeZone: 'UTC', active: true });
    if (url.pathname === '/rest/api/3/field') return json(200, data.fields);
    if (url.pathname === '/rest/api/3/search/approximate-count') return json(200, { count: data.issues.length });
    if (method === 'POST' && url.pathname === '/rest/api/3/search/jql') {
      const size = page(Number(body.maxResults)), from = body.nextPageToken ? Number(body.nextPageToken) : 0, want = new Set(body.fields ?? []);
      const slice = data.issues.slice(from, from + size).map((i) => ({ key: i.key, fields: Object.fromEntries(Object.entries(i.fields).filter(([k]) => want.size === 0 || want.has(k))) }));
      const next = from + size;
      return json(200, next < data.issues.length ? { issues: slice, nextPageToken: String(next), isLast: false } : { issues: slice, isLast: true });
    }
    return json(404, { errorMessages: ['fake jira: no such path'] });
  }) as typeof fetch;
}
