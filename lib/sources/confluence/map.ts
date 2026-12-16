// lib/sources/confluence/map.ts: one Confluence Cloud v2 page (untrusted JSON) to a `doc` row and its `documents` edges, through the shared document seam (lib/sources/docrow.ts).
// Facts verified against https://dac-static.atlassian.com/cloud/confluence/openapi-v2.v3.json on 2026-12-16:
//  - a page of `GET /wiki/api/v2/pages` (schema PageBulk) has id, status, title, spaceId, parentId, createdAt, `version` {createdAt, number, message, authorId}, `body` and `_links.webui`;
//  - with `body-format=storage` the body is `body.storage.value`; with `body-format=atlas_doc_format` it is `body.atlas_doc_format.value`, a STRING that holds the ADF JSON (schema BodyType);
//  - the modification time of a page is `version.createdAt` (the time of its latest version); `createdAt` of the page is its first version.
import { toPlainText } from '../../fetch/confluence.ts';
import { adfToMarkdown } from '../jira/adf.ts';
import { docFacts } from '../docs/classify.ts';
import { docRow } from '../docrow.ts';
import type { DocOutput } from '../docrow.ts';
import type { OpenItemDraft } from '../port.ts';
import type { Rec } from '../jira/shape.ts';
import { iso, isRec, num, str } from '../jira/shape.ts';

export type BodyFormat = 'storage' | 'atlas_doc_format';
export const PAGE_ID_RE = /^\d{1,20}$/;
/** Markup read per page: a longer body is cut before conversion (the converter is linear, this bounds time and memory). */
const MAX_BODY_IN = 8 * 1024 * 1024;
const MAX_ADF_JSON = 4 * 1024 * 1024;
const HEADING = /<h([1-6])\b[^>]*>([\s\S]{0,2000}?)<\/h\1\s*>/gi;

export interface MapEnv {
  tenant: string;
  /** The space key: part of the repo id `confluence/<tenant>/<KEY>`. */
  space: string;
  /** The site origin (`https://acme.atlassian.net`), for links; absent: no link. */
  siteUrl?: string;
  bodyFormat: BodyFormat;
  maxTextBytes: number;
  tracker: string;
  projects?: ReadonlySet<string>;
}
export interface MappedPage extends DocOutput { id: string; modified: string | undefined }

/** The repo id of a space: the `repo` field of its doc rows. */
export const repoOf = (tenant: string, space: string): string => `confluence/${tenant}/${space}`;

/** Plain text and headings of a body. The text is bounded: markup is cut at MAX_BODY_IN, an ADF document over 4 MiB is not parsed. `problem` says why a body was not read. */
function bodyText(page: Rec, format: BodyFormat): { text: string; headings: string[]; cut: boolean; problem?: string } {
  const body = isRec(page.body) ? page.body : {}, part = isRec(body[format]) ? body[format] : {}, value = typeof part.value === 'string' ? part.value : '';
  if (format === 'storage') {
    const cut = value.length > MAX_BODY_IN, markup = cut ? value.slice(0, MAX_BODY_IN) : value, headings: string[] = [];
    for (const m of markup.matchAll(HEADING)) { const h = toPlainText(m[2] as string, 200); if (h && headings.length < 100) headings.push(h); }
    return { text: toPlainText(markup, Number.MAX_SAFE_INTEGER), headings, cut };
  }
  if (value.length > MAX_ADF_JSON) return { text: '', headings: [], cut: true, problem: `the ADF body is ${value.length} characters, over ${MAX_ADF_JSON}; its text was not read` };
  let doc: unknown;
  try { doc = JSON.parse(value); } catch { return { text: '', headings: [], cut: false, ...(value ? { problem: 'the ADF body is not valid JSON; its text was not read' } : {}) }; }
  const md = adfToMarkdown(doc).markdown.trim();
  return { text: md, headings: docFacts(md).headings, cut: false };
}

/** The doc row of a page, or null when the answer lacks a usable id. `labels` are the page's label names (absent: not read). */
export function mapPage(page: Rec, env: MapEnv, labels?: readonly string[]): (MappedPage & { notes: OpenItemDraft[] }) | null {
  const pid = typeof page.id === 'number' ? String(page.id) : str(page.id);
  if (pid === undefined || !PAGE_ID_RE.test(pid)) return null;
  const ver = isRec(page.version) ? page.version : {}, modified = iso(ver.createdAt) ?? iso(page.createdAt);
  const repo = repoOf(env.tenant, env.space), id = `${repo}:${pid}`, notes: OpenItemDraft[] = [];
  const b = bodyText(page, env.bodyFormat);
  if (b.problem) notes.push({ class: 'limit', subject: id, text: `${b.problem}.` });
  const webui = isRec(page._links) ? str(page._links.webui) : undefined;
  const url = env.siteUrl && webui?.startsWith('/') && !webui.startsWith('//') ? `${env.siteUrl}/wiki${webui}`.slice(0, 500) : undefined;
  const x: Record<string, unknown> = { 'confluence.page_id': pid, 'confluence.space': env.space };
  const status = str(page.status), v = num(ver.number), parent = typeof page.parentId === 'string' && PAGE_ID_RE.test(page.parentId) ? page.parentId : undefined;
  if (status) x['confluence.status'] = status;
  if (v !== undefined) x['confluence.version'] = v;
  if (parent) x['confluence.parent_id'] = parent;
  if (labels !== undefined && labels.length) x['confluence.labels'] = [...labels];
  if (b.cut && !b.problem) x['confluence.body_cut'] = true;
  const out = docRow({
    repo, path: pid, src: { system: 'confluence', tenant: env.tenant, native_id: pid, ...(url ? { url } : {}) },
    title: (str(page.title) ?? `page ${pid}`).slice(0, 500), headings: b.headings, text: b.text, evidenceRef: pid, tracker: env.tracker, ...(env.projects ? { projects: env.projects } : {}),
    maxTextBytes: env.maxTextBytes, ...(modified ? { lastModified: modified } : {}), x,
  });
  return { ...out, id, modified, notes };
}
