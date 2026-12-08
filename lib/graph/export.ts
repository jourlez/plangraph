// Graph export: the edges `reach` returns, as Mermaid or Graphviz DOT text. Pure functions, no I/O. Labels are the node ids, never ticket
// titles (titles are untrusted text and about three times larger). Every id is untrusted text: Mermaid nodes get sequential aliases (n0,
// n1, ...) with the id as a quoted label, DOT ids are quoted strings. Nothing is truncated: Mermaid refuses past its own default limits
// (maxEdges 500, maxTextSize 50000) and DOT only warns past DOT_WARN_EDGES.
export type ExportEdge = { src: string; rel: string; dst: string };

export const MERMAID_MAX_EDGES = 500;
export const MERMAID_MAX_TEXT = 50000;
export const DOT_WARN_EDGES = 5000;

// A label inside Mermaid's double quotes: `#` first (it opens an entity), then `"`, the angle brackets (no HTML), and line breaks to a space.
const mermaidLabel = (s: string): string => s.replace(/#/g, '#35;').replace(/"/g, '#quot;').replace(/</g, '#lt;').replace(/>/g, '#gt;').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ');
// A DOT quoted string: backslash and quote escaped, line breaks written as \n, other control characters to a space.
const dotString = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r\n|\r|\n/g, '\\n').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')}"`;

export function toMermaid(edges: readonly ExportEdge[]): { ok: true; text: string } | { ok: false; reason: string } {
  if (edges.length > MERMAID_MAX_EDGES) return { ok: false, reason: `refusing: ${edges.length} edges exceed Mermaid's default limit of ${MERMAID_MAX_EDGES} (maxEdges); narrow with --rel or --depth, or use --format dot` };
  const alias = new Map<string, string>(), decl: string[] = [], body: string[] = [];
  const nodeOf = (id: string): string => {
    let a = alias.get(id);
    if (a === undefined) { a = `n${alias.size}`; alias.set(id, a); decl.push(`  ${a}["${mermaidLabel(id)}"]`); }
    return a;
  };
  for (const e of edges) { const s = nodeOf(e.src), d = nodeOf(e.dst); body.push(`  ${s} -->|"${mermaidLabel(e.rel)}"| ${d}`); }
  const text = ['flowchart LR', ...decl, ...body].join('\n');
  if (text.length > MERMAID_MAX_TEXT) return { ok: false, reason: `refusing: the text is ${text.length} characters, over Mermaid's default limit of ${MERMAID_MAX_TEXT} (maxTextSize); narrow with --rel or --depth, or use --format dot` };
  return { ok: true, text };
}

export function toDot(edges: readonly ExportEdge[]): { text: string; warning: string | null } {
  const lines = ['digraph plangraph {', '  rankdir=LR;'];
  for (const e of edges) lines.push(`  ${dotString(e.src)} -> ${dotString(e.dst)} [label=${dotString(e.rel)}];`);
  lines.push('}');
  const warning = edges.length > DOT_WARN_EDGES ? `warning: ${edges.length} edges exceed ${DOT_WARN_EDGES}; the default dot layout may be very slow, lay it out with sfdp instead (sfdp -Tsvg)` : null;
  return { text: lines.join('\n'), warning };
}
