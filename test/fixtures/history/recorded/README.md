# Recorded source payloads (sanitized)

Shapes of real read-only responses from Azure DevOps (`ado/`), Azure Resource Manager and Monitor (`azure/`) and Microsoft Graph (`entra/`), recorded on 2026-12-15 for the plangraph 3.0 source adapters.

Sanitization rules (applied by a script, then verified by a scan):

- JSON structure and field names are kept exactly. Lists are cut to at most two entities; a `count` next to a `value` list is set to the kept length.
- Every GUID is replaced by a synthetic `00000000-0000-4000-8000-0000000000NN` (stable inside one file only).
- Every URL becomes `https://acme.example/<field>/<n>`, every email `user-<n>@acme.example`, Azure resource ids keep their provider and type segments but use synthetic subscription, resource group and resource names.
- Names and free text become `acme-<field>-<n>`. Only short enum-like values (status, state, kind, type, location, vote, sign-in audience and similar) and ISO timestamps are kept as recorded.
- Fields whose name suggests a secret (password, secret, token, credential, connection string) are replaced by `acme-redacted`. App settings are recorded by name only, and names are also replaced.
- No tokens, secrets, setting values or company identifiers are stored. The raw responses live outside the repository.

Numbers (ids, sizes, counts, durations) are kept as recorded; they are not identifying.
Files ending in `_403`, `_400` or `_empty` record an error body or an empty result on purpose.
