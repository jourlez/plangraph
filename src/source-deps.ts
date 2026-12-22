// The real world behind `plangraph ingest source` (lib/sources/build.ts takes a `SourceDeps` and never touches a process or the network itself): the Jira client of the connected,
// trusted site (the same decision, credentials and client `ingest fetch` uses; src/jira-tenant.ts stays the one place credentials are resolved, and only for a trusted site), the Azure
// clients bound to one trusted target by lib/fetch/az.ts azRunner over the user's own `az` (lib/fetch/az-exec.ts), and the trust proofs of lib/fetch/trust.ts. A test passes its own as `ctx.sourceDeps`.
import { azRunner } from '../lib/fetch/az.ts';
import { nodeAzExec } from '../lib/fetch/az-exec.ts';
import { canonicalTarget, isSiteProof, proveTrusted } from '../lib/fetch/trust.ts';
import { JiraError, makeClient } from '../lib/jira.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { makeGithubGet } from '../lib/sources/github/api.ts';
import { clientBase, isAliasName, resolveTenant, tenantCredentials } from './jira-tenant.ts';
import type { JiraSettings } from './jira-tenant.ts';
import type { Ctx } from './context.ts';

export function defaultSourceDeps(ctx: Ctx): SourceDeps {
  const az = nodeAzExec();
  return {
    proof: (target) => proveTrusted(target, ctx.env),
    az: (proof) => azRunner(proof, { exec: az, env: ctx.env }),
    github: (proof, tokenEnv) => { if (!isSiteProof(proof)) throw new Error('github: no trust proof'); return makeGithubGet({ token: () => ctx.env[tokenEnv], tokenName: tokenEnv, ...(ctx.fetch ? { fetch: ctx.fetch } : {}) }); },
    async jira() {
      const res = resolveTenant(ctx.config().jira as JiraSettings | undefined, ctx.root, ctx.env);
      if (res.aliasProblem !== null) throw new JiraError('bad_config', res.aliasProblem);
      const target = res.tenant === '' ? null : canonicalTarget(`jira:${res.tenant}`);
      const proof = target === null ? null : proveTrusted(target, ctx.env);
      const creds = await tenantCredentials(res, proof, ctx.env, ctx.exec ? { exec: ctx.exec } : {}); // refuses (not_trusted) with the exact trust line before any credential is read
      const { dcHosts, siteHosts, ...base } = clientBase(res, ctx.env);
      const client = makeClient({ baseConfig: base, creds, dcHosts, siteHosts, now: ctx.now, ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}) });
      const named = (ctx.config().jira as { tenant?: unknown } | undefined)?.tenant;
      const site = res.mode !== 'scoped' && typeof res.jira.base_url === 'string' && res.jira.base_url !== '' ? res.jira.base_url : undefined;
      const jql = typeof res.jira.jql === 'string' ? res.jira.jql.trim() : ''; // the connected alias's query (or the committed one): the one scope both Jira readers use
      return { client, tenant: res.alias ?? (isAliasName(named) ? named : res.tenant), ...(site !== undefined ? { siteUrl: site } : {}), ...(jql !== '' ? { jql } : {}) };
    },
  };
}
