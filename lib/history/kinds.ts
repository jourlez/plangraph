// The history tier's kind registry (docs/HISTORY.md): one declarative entry per kind with its fields, id rule, shard function and index columns.
// Everything else (validators, shard files, index tables, the docs test) is derived from this table; nothing here does I/O.
import crypto from 'node:crypto';
import { idHash, slug } from '../store2/layout.ts';

/** A field type. Strings are scalar checks; `{enum}`, `{list}` and `{obj}` nest. `map` is a free-form JSON object, `any` any JSON value. */
export type Ty = 'string' | 'text' | 'integer' | 'number' | 'boolean' | 'time' | 'when' | 'id' | 'person' | 'any' | 'map'
  | { readonly enum: readonly string[] } | { readonly list: Ty } | { readonly obj: readonly Field[] };
/** One field: `req` fields must be present and not null; every other field may be absent or null (missing is never an empty string). */
export interface Field { readonly name: string; readonly ty: Ty; readonly req?: boolean }
/** An index column: a scalar top-level field copied into the kind's table (a boolean is stored as 0 or 1). */
interface Column { readonly name: string; readonly sql: 'TEXT' | 'INTEGER' }
export interface Row { readonly [k: string]: unknown }
export interface KindDef {
  readonly name: string;
  /** The id rule in words (docs/HISTORY.md prints it). */
  readonly idRule: string;
  /** The kind's own fields, after the envelope. */
  readonly fields: readonly Field[];
  /** null when the row's id obeys the kind's rule, else the problem (the row has been checked for the fields the rule reads). */
  readonly checkId: (row: Row) => string | null;
  /** The shard (a relative path without extension) of a row: derived from the id and fields no later change can alter, so a row never moves. */
  readonly shard: (row: Row) => string;
  readonly columns: readonly Column[];
  /** Secondary indexes: each a list of column names (the envelope columns `gone`, `seen` and the fields in `columns`). */
  readonly indexes: readonly (readonly string[])[];
  /** A field a shard over its size limit may drop, from the largest rows first: detail the row is still true without. */
  readonly droppable?: string;
}

// ---------- limits ----------
/** A shard file is at most this many bytes (the index cap per file is 64 MiB; a shard is rewritten whole, so a small bound keeps every refresh cheap). */
export const MAX_SHARD_BYTES = 8 * 1024 * 1024;
/** One row (one line) is at most this many bytes, so a shard always holds at least two rows. */
export const MAX_ROW_BYTES = 4 * 1024 * 1024;

// ---------- field helpers ----------
const f = (name: string, ty: Ty, req = false): Field => (req ? { name, ty, req } : { name, ty });
const R = true;
const list = (ty: Ty): Ty => ({ list: ty });
const obj = (...fields: Field[]): Ty => ({ obj: fields });
const en = (...values: string[]): Ty => ({ enum: values });
const objs = (...fields: Field[]): Ty => list(obj(...fields));
const EVIDENCE = objs(f('kind', 'string', R), f('ref', 'text'), f('weight', 'number'));
const CONFIDENCE = en('declared', 'deterministic', 'inferred');

/** The edge types, in the order docs/HISTORY.md lists them (the one source of the list: the edge kind's enum and the queries read it). */
export const EDGE_TYPES = Object.freeze(['relates', 'blocks', 'duplicates', 'parent_of', 'touches', 'implements', 'deployed_as', 'pins', 'owns', 'in_sprint', 'fixed_in', 'decided_by', 'supersedes', 'documents', 'references', 'in', 'attached_to', 'uses', 'mentions', 'declares', 'reads'] as const);
const DOC_KINDS = Object.freeze(['plan', 'spec', 'adr', 'readme', 'agent_instructions', 'runbook', 'register', 'other'] as const);
const S = 'string';

// ---------- shard helpers ----------
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/;
/** A file-system-safe, case-stable name for any text: the text itself when it is already lower-case word characters, else a readable slug plus 8 hex of the exact text (two spellings never share a file, even on a case-insensitive disk). */
export function slugOf(raw: string): string {
  if (/^[a-z0-9]([a-z0-9._-]{0,46}[a-z0-9])?$/.test(raw) && !RESERVED.test(raw)) return raw;
  const s = slug(raw).replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 40) || 'x';
  return `${s}~${idHash(raw).slice(0, 8)}`;
}
const hexOf = (id: string, n: number): string => crypto.createHash('sha256').update(id).digest('hex').slice(0, n);
const hex1 = (id: string): string => hexOf(id, 1);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** `jira:ACME-12` -> project `ACME`, number 12 (the key after the first colon: a trailing number after an optional `-` or `#`). */
function workKey(id: string): { project: string; n: number } {
  const key = id.slice(id.indexOf(':') + 1), m = /^(.*?)[-#]?(\d+)$/.exec(key);
  return m ? { project: m[1] || 'none', n: Number(m[2]) } : { project: key || 'none', n: 0 };
}
const year = (t: unknown): string => str(t).slice(0, 4);
const month = (t: unknown): string => str(t).slice(0, 7); // 2026-03
const ALL = (): string => 'all';
const SYS_ID = /^[a-z][a-z0-9-]*:\S.*$/;
const sysId = (what: string) => (r: Row): string | null => (SYS_ID.test(str(r.id)) ? null : `id must be "<system>:<native id>" for ${what}, such as "jira:123"`);
const anyId = (): string | null => null;
const person = (r: Row): string | null => (/^person:[a-z0-9][a-z0-9._-]*$/.test(str(r.id)) ? null : 'id must be "person:<slug>" (lower-case letters, digits, dot, dash, underscore)');
const eq = (want: (r: Row) => string, how: string) => (r: Row): string | null => (str(r.id) === want(r) ? null : `id must be ${how} (here "${want(r)}")`);

const col = (name: string, sql: Column['sql'] = 'TEXT'): Column => ({ name, sql });

const def = (d: KindDef): KindDef => d;

const KINDS_LIST: readonly KindDef[] = [
  def({
    name: 'work_item', idRule: '`<tracker>:<key>`, for example `jira:ACME-12`',
    fields: [f('tracker', S, R), f('project', S, R), f('key', S, R), f('type', S, R), f('hierarchy', 'integer'), f('status', S, R), f('status_category', en('new', 'indeterminate', 'done'), R), f('resolution', S), f('priority', S), f('summary', S, R),
      f('created', 'time', R), f('updated', 'time', R), f('resolved', 'time'), f('due', 'time'), f('assignee', 'person'), f('reporter', 'person'), f('creator', 'person'), f('labels', list(S), R), f('components', list(S), R),
      f('fix_versions', list('id'), R), f('affects_versions', list('id'), R), f('sprints', list('id'), R), f('epic', 'id'), f('parent', 'id'), f('subtasks', list('id'), R), f('points', 'number'),
      f('estimate_s', 'integer'), f('spent_s', 'integer'), f('remaining_s', 'integer'), f('environment', 'text'), f('security_level', S),
      f('links', objs(f('type', S, R), f('direction', en('out', 'in'), R), f('to', 'id', R)), R), f('custom', 'map', R),
      f('counts', obj(f('comments', 'integer', R), f('changes', 'integer', R), f('attachments', 'integer', R), f('worklogs', 'integer', R), f('remote_links', 'integer', R)), R),
      f('workflow', obj(f('status_id', S), f('status_since', 'time'))), f('watchers', list('person')), f('voters', list('person')),
      f('derived', obj(f('time_in_status', 'map'), f('cycle_time_s', 'integer'), f('reopen_count', 'integer')))],
    checkId: eq((r) => `${str(r.tracker)}:${str(r.key)}`, '"<tracker>:<key>"'),
    shard: (r) => { const k = workKey(str(r.id)); return `${slugOf(k.project)}/${Math.floor(k.n / 1000)}`; },
    columns: [col('key'), col('project'), col('type'), col('status'), col('status_category'), col('assignee'), col('parent'), col('epic'), col('created'), col('updated'), col('resolved'), col('summary')],
    indexes: [['key'], ['project'], ['status'], ['assignee'], ['parent'], ['updated'], ['epic']],
  }),
  def({
    name: 'work_item_detail', idRule: 'the id of its `work_item`',
    fields: [f('description', 'text'), f('comments', objs(f('id', S, R), f('author', 'person'), f('created', 'time', R), f('updated', 'time'), f('body', 'text', R), f('visibility', 'any')), R),
      f('changelog', objs(f('id', S, R), f('author', 'person'), f('created', 'time', R), f('items', objs(f('field', S, R), f('from', 'any'), f('to', 'any')), R)), R),
      f('attachments', objs(f('id', S, R), f('filename', S, R), f('size', 'integer'), f('mime', S), f('author', 'person'), f('created', 'time'), f('url', S), f('sha256', S), f('class', en('image', 'video', 'text', 'other')), f('inline_refs', list(S)),
        f('mirror', obj(f('state', en('none', 'mirrored'), R), f('path', S), f('bytes', 'integer')))), R),
      f('worklogs', objs(f('id', S, R), f('author', 'person'), f('started', 'time'), f('seconds', 'integer'), f('comment', 'text')), R),
      f('remote_links', objs(f('id', S), f('title', 'text'), f('url', S, R), f('relationship', S), f('application', S)), R), f('dev', 'map'), f('media_refs', list(S))],
    checkId: sysId('the ticket'),
    shard: (r) => { const k = workKey(str(r.id)); return `${slugOf(k.project)}/${Math.floor(k.n / 50)}`; },
    columns: [], indexes: [],
  }),
  def({
    name: 'sprint', idRule: '`<system>:<native id>`, for example `jira:1587`',
    fields: [f('name', S, R), f('board', 'id'), f('state', en('future', 'active', 'closed'), R), f('start', 'time'), f('end', 'time'), f('complete', 'time'), f('goal', 'text')],
    checkId: sysId('a sprint'), shard: ALL, columns: [col('name'), col('board'), col('state'), col('start')], indexes: [['board'], ['state']],
  }),
  def({
    name: 'board', idRule: '`<system>:<native id>`',
    fields: [f('name', S, R), f('type', S), f('projects', list(S), R), f('filter_jql', 'text')],
    checkId: sysId('a board'), shard: ALL, columns: [col('name'), col('type')], indexes: [],
  }),
  def({
    name: 'release', idRule: '`<system>:<native id>`, for example `jira:21433`',
    fields: [f('project', S, R), f('name', S, R), f('description', 'text'), f('released', 'boolean', R), f('release_date', 'when'), f('archived', 'boolean'), f('work_items', list('id'))],
    checkId: sysId('a release'), shard: (r) => slugOf(str(r.project)), columns: [col('project'), col('name'), col('released', 'INTEGER'), col('release_date')], indexes: [['project'], ['name']],
  }),
  def({
    name: 'person', idRule: '`person:<slug>`, for example `person:jane-doe`',
    fields: [f('display_name', S, R), f('aliases', list(S), R), f('identifiers', objs(f('system', S, R), f('id_kind', S, R), f('value', S, R))), f('active', 'boolean'), f('team', S), f('bot', 'boolean')],
    checkId: person, shard: ALL, columns: [col('display_name'), col('active', 'INTEGER'), col('team'), col('bot', 'INTEGER')], indexes: [['display_name']],
  }),
  def({
    name: 'repo', idRule: '`<host>/<path>`, for example `azure-devops/<org>/<project>/<repo>`',
    fields: [f('host', S, R), f('org', S), f('project', S), f('name', S, R), f('url', S), f('default_branch', S), f('disabled', 'boolean'), f('size_bytes', 'integer'), f('created', 'time'),
      f('last_commit', obj(f('sha', S, R), f('date', 'time', R), f('author', 'person'))), f('commit_count', 'integer'), f('first_commit', 'time'),
      f('contributors', objs(f('person', 'person', R), f('commits', 'integer', R), f('first', 'time'), f('last', 'time'))), f('branches', obj(f('count', 'integer', R), f('stale_90d', 'integer'), f('protected', list(S)))),
      f('languages', 'map'), f('build', obj(f('frameworks', list(S)), f('sdk_versions', list(S)), f('package_managers', list(S)), f('lockfiles', list(S)))),
      f('packages', objs(f('ecosystem', S, R), f('name', S, R), f('spec', S), f('resolved', S), f('scope', S), f('file', S))), f('codeowners', objs(f('pattern', S, R), f('owners', list(S), R))),
      f('pipelines', list('id')), f('docs', list('id')), f('policies', 'map'), f('tags', list(S)), f('commits_by_year', 'map'), f('top_level_dirs', list(S)), f('readme_text', 'text'), f('submodules', list('map'))],
    checkId: (r) => (str(r.id).startsWith(`${str(r.host)}/`) && str(r.id).length > str(r.host).length + 1 ? null : 'id must be "<host>/<path>" and start with the host field'),
    shard: ALL, columns: [col('host'), col('org'), col('project'), col('name'), col('disabled', 'INTEGER'), col('commit_count', 'INTEGER'), col('first_commit')], indexes: [['name'], ['host']],
  }),
  def({
    name: 'commit_ref', idRule: '`<repo id>@<sha>`',
    fields: [f('repo', 'id', R), f('sha', S, R), f('date', 'time', R), f('author', 'person'), f('subject', 'text', R), f('work_items', list('id'), R), f('files_changed', 'integer'), f('insertions', 'integer'), f('deletions', 'integer'), f('paths', list(S))],
    checkId: eq((r) => `${str(r.repo)}@${str(r.sha)}`, '"<repo>@<sha>"'),
    shard: (r) => `${slugOf(str(r.repo))}/${month(r.date)}-${Number.parseInt(hexOf(str(r.id), 1), 16) % 8}`,
    columns: [col('repo'), col('sha'), col('date'), col('author'), col('files_changed', 'INTEGER')], indexes: [['repo', 'date'], ['sha'], ['date'], ['author']],
    droppable: 'paths',
  }),
  def({
    name: 'pull_request', droppable: 'threads', idRule: '`<repo id>#<number>`, for example `azure-devops/<org>/<project>/<repo>#12`',
    fields: [f('repo', 'id', R), f('title', 'text', R), f('description', 'text'), f('state', S, R), f('author', 'person'), f('created', 'time', R), f('closed', 'time'), f('source_branch', S), f('target_branch', S),
      f('reviewers', objs(f('person', 'person', R), f('vote', 'integer'))), f('work_items', list('id'), R), f('labels', list(S)), f('comment_count', 'integer'), f('threads', list('map')), f('commit_shas', list(S)), f('files_changed', 'integer'), f('merge_commit', S)],
    checkId: (r) => (new RegExp(`^${str(r.repo).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#[0-9]+$`).test(str(r.id)) ? null : 'id must be "<repo>#<number>"'),
    shard: (r) => { const id = str(r.id), at = id.lastIndexOf('#'); return `${slugOf(id.slice(0, at))}/${Math.floor(Number(id.slice(at + 1)) / 250)}`; },
    columns: [col('repo'), col('state'), col('author'), col('created'), col('closed'), col('target_branch')], indexes: [['repo'], ['state'], ['author']],
  }),
  def({
    name: 'pipeline', idRule: '`<system>:<native id>`',
    fields: [f('project', S), f('name', S, R), f('repo', 'id'), f('yaml_path', S), f('triggers', list(S)),
      f('runs', objs(f('window_days', 'integer', R), f('total', 'integer'), f('succeeded', 'integer'), f('failed', 'integer'), f('last_run', 'time'), f('last_result', S))), f('deploys_to', list('id')), f('definition', 'text'), f('recent_runs', list('map'))],
    checkId: sysId('a pipeline'), shard: (r) => `${slugOf(str(r.project) || 'none')}/${hex1(str(r.id))}`, columns: [col('project'), col('name'), col('repo')], indexes: [['repo'], ['name']],
  }),
  def({
    name: 'package', idRule: '`<ecosystem>:<name>`, for example `nuget:Newtonsoft.Json`',
    fields: [f('ecosystem', S, R), f('name', S, R), f('feed', S), f('internal', 'boolean')],
    checkId: eq((r) => `${str(r.ecosystem)}:${str(r.name)}`, '"<ecosystem>:<name>"'), shard: (r) => slugOf(str(r.ecosystem)), columns: [col('ecosystem'), col('name'), col('internal', 'INTEGER')], indexes: [['name']],
  }),
  def({
    name: 'resource', idRule: '`<provider>:<account>/<name>`, for example `azure:0000aaaa/prod-app`',
    fields: [f('provider', S, R), f('account', S, R), f('group', S), f('type', S, R), f('name', S, R), f('resource_kind', S), f('location', S), f('sku', S), f('state', S), f('env', en('prod', 'nonprod', 'unknown'), R), f('env_rule', S),
      f('tags', 'map'), f('last_modified', 'time'), f('runtime', obj(f('stack', S), f('version', S), f('model', S))), f('hostnames', list(S)), f('settings', list(S)),
      f('metrics', obj(f('source', S), f('window_days', 'integer'), f('executions_30d', 'integer'), f('executions_90d', 'integer'), f('last_active', 'when'))), f('functions', list(S)), f('identity', S),
      f('access', obj(f('readable', 'boolean', R), f('reason', 'text'))), f('config', 'map'), f('service_plan', S), f('deploy_slots', list(S))],
    checkId: (r) => (str(r.id).startsWith(`${str(r.provider)}:${str(r.account)}/`) && str(r.id).length > `${str(r.provider)}:${str(r.account)}/`.length ? null : 'id must be "<provider>:<account>/<name>"'),
    shard: (r) => slugOf(str(r.account)), columns: [col('provider'), col('account'), col('group'), col('type'), col('name'), col('state'), col('env')], indexes: [['name'], ['type'], ['account'], ['env']],
  }),
  def({
    name: 'account', idRule: '`<provider>:<native id>`, for example `azure:0000aaaa`',
    fields: [f('provider', S, R), f('name', S, R), f('account_kind', S, R), f('readable', 'boolean', R), f('reason', 'text'), f('last_attempt', 'time')],
    checkId: (r) => (str(r.id).startsWith(`${str(r.provider)}:`) && str(r.id).length > str(r.provider).length + 1 ? null : 'id must be "<provider>:<native id>" and start with the provider field'),
    shard: ALL, columns: [col('provider'), col('name'), col('account_kind'), col('readable', 'INTEGER')], indexes: [],
  }),
  def({
    name: 'doc', idRule: '`<repo id>:<path>`',
    fields: [f('repo', 'id', R), f('path', S, R), f('doc_kind', en(...DOC_KINDS), R), f('title', 'text'), f('headings', list('text')), f('size', 'integer'), f('last_modified', 'time'),
      f('refs', obj(f('work_items', list('id')), f('repos', list('id')), f('resources', list('id')))), f('text', 'text'), f('h_content', S)],
    checkId: eq((r) => `${str(r.repo)}:${str(r.path)}`, '"<repo>:<path>"'), shard: (r) => `${slugOf(str(r.repo))}/${hex1(str(r.id))}`,
    columns: [col('repo'), col('path'), col('doc_kind'), col('title')], indexes: [['repo'], ['path']],
  }),
  def({
    name: 'decision', idRule: 'any non-empty id (the source decides)',
    fields: [f('text', 'text', R), f('status', en('proposed', 'accepted', 'superseded'), R), f('date', 'time'), f('owner', 'person'), f('source', 'id'), f('affects', list('id')), f('supersedes', 'id')],
    checkId: anyId, shard: ALL, columns: [col('status'), col('date'), col('owner')], indexes: [['status']],
  }),
  def({
    name: 'edge', idRule: '`<type>|<from>|<to>`',
    fields: [f('type', en(...EDGE_TYPES), R), f('from', 'id', R), f('to', 'id', R), f('evidence', EVIDENCE, R), f('confidence', CONFIDENCE, R), f('since', 'time'), f('until', 'time'),
      f('confidence_history', objs(f('at', 'time', R), f('from', CONFIDENCE), f('to', CONFIDENCE, R), f('reason', 'text'), f('evidence', EVIDENCE), f('by', S)), R), f('confirmed_by', 'person'), f('confirmed_at', 'time')],
    checkId: eq((r) => `${str(r.type)}|${str(r.from)}|${str(r.to)}`, '"<type>|<from>|<to>"'), shard: (r) => `${slugOf(str(r.type))}/${hexOf(str(r.id), 2)}`,
    columns: [col('type'), col('from'), col('to'), col('confidence')], indexes: [['from'], ['to'], ['type'], ['type', 'from']],
  }),
  def({
    name: 'open_item', idRule: 'any non-empty id',
    fields: [f('class', en('access', 'unverified', 'conflict', 'gap', 'limit'), R), f('text', 'text', R), f('needs', 'text'), f('subject', 'id'), f('opened', 'time', R), f('owner', 'person'), f('status', en('open', 'closed'), R), f('closed_reason', 'text')],
    checkId: anyId, shard: ALL, columns: [col('class'), col('status'), col('subject'), col('opened')], indexes: [['status'], ['subject']],
  }),
  def({
    name: 'source_run', idRule: 'any non-empty id',
    fields: [f('source', S, R), f('started', 'time', R), f('finished', 'time'), f('tool', obj(f('name', S, R), f('version', S, R))), f('mode', en('full', 'delta'), R),
      f('counts', obj(f('fetched', 'integer', R), f('added', 'integer', R), f('changed', 'integer', R), f('gone', 'integer', R))),
      f('reconcile', obj(f('expected', 'integer'), f('actual', 'integer'), f('exclusions', list('any')), f('ok', 'boolean', R))), f('errors', list('text'))],
    checkId: anyId, shard: (r) => `${slugOf(str(r.source))}/${year(r.started)}`, columns: [col('source'), col('started'), col('mode')], indexes: [['source', 'started']],
  }),
  def({
    name: 'directory', idRule: '`<system>:<tenant id>`, for example `entra:11111111-aaaa`',
    fields: [f('tenant_id', S, R), f('name', S, R), f('brand', S), f('env', S), f('directory_kind', en('workforce', 'customer'), R), f('status', en('active', 'retired'), R), f('readable', 'boolean', R)],
    checkId: sysId('a directory'), shard: ALL, columns: [col('tenant_id'), col('name'), col('brand'), col('env'), col('directory_kind'), col('status')], indexes: [['tenant_id']],
  }),
  def({
    name: 'app_registration', idRule: '`<system>:<client id>`',
    fields: [f('client_id', S, R), f('display_name', S, R), f('role', S), f('client_type', S), f('sign_in_audience', S), f('redirect_uris', objs(f('uri', S, R), f('host_kind', en('front-door', 'custom-domain', 'preview', 'other'), R))),
      f('native_auth', 'any'), f('permissions', list(S)), f('service_principal_enabled', 'boolean'), f('assignment_required', 'boolean'), f('created', 'time'), f('retired', obj(f('at', 'time', R), f('work_item', 'id'))),
      f('checks', objs(f('name', S, R), f('method', 'text', R), f('result', 'text', R), f('at', 'time', R))), f('notes', objs(f('text', 'text', R), f('source', S)))],
    checkId: sysId('an app registration'), shard: ALL, columns: [col('client_id'), col('display_name'), col('role')], indexes: [['client_id']],
  }),
  def({
    name: 'user_flow', idRule: '`<system>:<native id>`',
    fields: [f('name', S, R), f('type', S, R), f('app_registrations', list('id'), R)],
    checkId: sysId('a user flow'), shard: ALL, columns: [col('name'), col('type')], indexes: [],
  }),
  def({
    name: 'access_policy', idRule: '`<system>:<native id>`',
    fields: [f('name', S, R), f('state', S, R), f('target', 'text', R)],
    checkId: sysId('an access policy'), shard: ALL, columns: [col('name'), col('state')], indexes: [],
  }),
  def({
    name: 'project', idRule: '`<system>:<project key>`, for example `jira:ACME`',
    fields: [f('key', S, R), f('name', S, R), f('lead', 'person'), f('type', S), f('category', S), f('issue_types', list(S))],
    checkId: sysId('a project'), shard: ALL, columns: [col('key'), col('name'), col('lead')], indexes: [['key']],
  }),
  def({
    name: 'workflow', idRule: '`<system>:<native id>`',
    fields: [f('name', S, R), f('project', S), f('statuses', objs(f('id', S), f('name', S, R), f('category', S)), R), f('transitions', objs(f('id', S), f('name', S), f('from', list(S), R), f('to', S, R)), R)],
    checkId: sysId('a workflow'), shard: ALL, columns: [col('name'), col('project')], indexes: [],
  }),
  def({
    name: 'field', idRule: '`<system>:<native field id>`, for example `jira:customfield_10020`',
    fields: [f('name', S, R), f('type', S), f('custom', 'boolean', R), f('schema', 'map')],
    checkId: sysId('a field'), shard: ALL, columns: [col('name'), col('type'), col('custom', 'INTEGER')], indexes: [['name']],
  }),
  def({
    name: 'api_operation', idRule: '`<spec key>#<METHOD> <path>`, for example `local/files:/specs/orders.json#GET /api/orders/{id}`; the spec key is `<repo id or local/specs>:<file path>`',
    fields: [f('spec', S, R), f('method', en('GET', 'PUT', 'POST', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'TRACE', 'RPC', 'SEND', 'RECEIVE', 'QUERY', 'MUTATION', 'SUBSCRIPTION'), R), f('path', S, R), f('operation_id', S), f('summary', 'text'), f('tags', list(S)), f('deprecated', 'boolean'),
      f('spec_title', S), f('spec_version', S), f('servers', list(S)), f('repo', 'id')],
    checkId: eq((r) => `${str(r.spec)}#${str(r.method)} ${str(r.path)}`, '"<spec>#<METHOD> <path>"'), shard: (r) => `${slugOf(str(r.spec))}/${hex1(str(r.id))}`,
    columns: [col('spec'), col('method'), col('path'), col('operation_id'), col('repo'), col('deprecated', 'INTEGER')], indexes: [['spec'], ['path'], ['operation_id'], ['repo']],
  }),
  def({
    name: 'symbol', idRule: '`<index key>#<symbol>`, for example `acme/orders:index.scip#scip-dotnet nuget Acme.Orders 1.0.0 Acme.Orders/OrderService#`; the index key is `<repo id or local/indexes>:<file path>`',
    fields: [f('index', S, R), f('symbol', S, R), f('name', S), f('symbol_kind', en('type', 'method', 'term'), R), f('member', 'boolean'), f('file', S), f('repo', 'id'), f('enclosing', S), f('language', S), f('implements', list(S)), f('documentation', 'text')],
    checkId: eq((r) => `${str(r.index)}#${str(r.symbol)}`, '"<index>#<symbol>"'), shard: (r) => `${slugOf(str(r.index))}/${hexOf(str(r.id), 2)}`,
    columns: [col('index'), col('name'), col('symbol_kind'), col('file'), col('repo'), col('language')], indexes: [['index'], ['name'], ['repo']],
  }),
  def({
    name: 'data_object', idRule: '`<database project>#<schema>.<name>` in lower case, where the database project is `<repo id>:<path of the .sqlproj>`, for example `local/shop:db/Shop.sqlproj#dbo.orders`',
    fields: [f('database', S, R), f('schema', S, R), f('name', S, R), f('full_name', S, R), f('object_kind', en('table', 'view', 'procedure', 'function', 'trigger', 'type', 'sequence', 'synonym'), R), f('repo', 'id'), f('file', S)],
    checkId: eq((r) => `${str(r.database)}#${`${str(r.schema)}.${str(r.name)}`.toLowerCase()}`, '"<database>#<schema>.<name>"'), shard: (r) => `${slugOf(str(r.database))}/${hex1(str(r.id))}`,
    columns: [col('database'), col('name'), col('full_name'), col('object_kind'), col('repo')], indexes: [['name'], ['database']],
  }),
  def({
    name: 'deployment', idRule: '`<resource id>@<native deployment id>`, for example `azure:0000aaaa/prod-app@5f2c9d0e`',
    fields: [f('resource', 'id', R), f('at', 'time', R), f('finished', 'time'), f('tool', S), f('author', 'person'), f('state', S), f('active', 'boolean'), f('commit', S), f('branch', S),
      f('build', obj(f('system', S, R), f('org', S), f('project', S), f('id', S, R), f('number', S), f('release', S))), f('message', 'text')],
    checkId: (r) => (str(r.id).startsWith(`${str(r.resource)}@`) && str(r.id).length > str(r.resource).length + 1 ? null : 'id must be "<resource>@<native deployment id>"'),
    shard: (r) => `${slugOf(str(r.resource).split('/')[0] as string)}/${hexOf(str(r.resource), 2)}`,
    columns: [col('resource'), col('at'), col('tool'), col('author'), col('commit')], indexes: [['resource', 'at'], ['commit']],
  }),
  def({
    name: 'pipeline_run', idRule: '`<system>:<native id>`, for example `azure-devops:<org>/<project>/run/2001`',
    fields: [f('pipeline', 'id', R), f('project', S, R), f('org', S), f('build', S, R), f('number', S), f('result', S), f('started', 'time'), f('finished', 'time', R), f('commit', S), f('branch', S), f('reason', S), f('requested_for', 'person')],
    checkId: sysId('a pipeline run'), shard: (r) => `${slugOf(str(r.project))}/${month(r.finished)}-${hex1(str(r.id))}`,
    columns: [col('pipeline'), col('org'), col('build'), col('finished'), col('commit'), col('result')], indexes: [['pipeline', 'finished'], ['build'], ['commit']],
  }),
  def({
    name: 'setting', idRule: '`setting:<name>`, for example `setting:Smtp:Host`',
    fields: [f('name', S, R)], // the name only: a value is never read into a row
    checkId: eq((r) => `setting:${str(r.name)}`, '"setting:<name>"'), shard: (r) => hex1(str(r.id)), columns: [col('name')], indexes: [['name']],
  }),
];

/** Every kind, in the order docs/HISTORY.md lists them. */
export const KINDS: ReadonlyMap<string, KindDef> = new Map(KINDS_LIST.map((k) => [k.name, k]));
export const KIND_NAMES: readonly string[] = Object.freeze(KINDS_LIST.map((k) => k.name));
/** Fields of the envelope every row carries (docs/HISTORY.md section Envelope). */
export const ENVELOPE_FIELDS: readonly string[] = Object.freeze(['v', 'kind', 'id', 'src', 'seen', 'first_seen', 'h', 'gone', 'x']);
/** The envelope columns every kind's table has, besides `id`, `shard` and `json`. */
const ENVELOPE_COLUMNS: readonly string[] = Object.freeze(['gone', 'seen']);
export const HISTORY_VERSION = 1;

// A registry that disagrees with itself is a programming error: caught when the module loads (and by test/history-kinds.test.ts).
/** Throws on a kind list that disagrees with itself: a bad kind name, a repeated field, a field that collides with the envelope, a column that is not a scalar field or has the wrong SQL type, an index over a column the table lacks. */
export function checkRegistry(kinds: readonly KindDef[]): void {
  const scalar = (t: Ty): boolean => typeof t === 'string' && t !== 'any' && t !== 'map';
  for (const k of kinds) {
    if (!/^[a-z][a-z_]*$/.test(k.name)) throw new Error(`bad kind name ${k.name}`);
    const byName = new Map(k.fields.map((x) => [x.name, x]));
    if (byName.size !== k.fields.length) throw new Error(`${k.name}: duplicate field`);
    for (const x of k.fields) if (ENVELOPE_FIELDS.includes(x.name) || x.name === 'kind') throw new Error(`${k.name}: field ${x.name} collides with the envelope`);
    for (const c of k.columns) {
      const x = byName.get(c.name);
      if (!x || (!scalar(x.ty) && !(typeof x.ty === 'object' && 'enum' in x.ty))) throw new Error(`${k.name}: column ${c.name} is not a scalar field`);
      if ((x.ty === 'integer' || x.ty === 'boolean') !== (c.sql === 'INTEGER')) throw new Error(`${k.name}: column ${c.name} has the wrong SQL type`);
    }
    const cols = new Set([...ENVELOPE_COLUMNS, ...k.columns.map((c) => c.name)]);
    for (const ix of k.indexes) for (const c of ix) if (!cols.has(c)) throw new Error(`${k.name}: index column ${c} is not a column`);
  }
}
checkRegistry(KINDS_LIST);
