// A requirement read by `plangraph spec ingest` has the source `spec:<doc id>`. `status --spec` counts it; the requirement counts, the traceability matrix
// and `ingest trace` are about criteria and leave it out.
export const specSourced = (r: Readonly<Record<string, unknown>>): boolean => typeof r.source === 'string' && r.source.startsWith('spec:');
