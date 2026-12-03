# OKF source conversion contract

Use the existing Contextory producer and validator, pinned to
[OKF 0.2 at ad30107c31c06aec8a7d5636e0d1058118604e6f](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/ad30107c31c06aec8a7d5636e0d1058118604e6f/SPEC.md).
Do not fetch a moving upstream specification during conversion.

- Each concept is Markdown with YAML frontmatter and a nonempty `type`.
- The Contextory producer also requires `title`, `generated.by`, an ISO-offset
  `generated.at`, nonempty `sources`, and `x_contextory.profile: contextory/1`.
- `x_contextory.identity` contains exact connector, instance and immutable ID;
  kind, retained vendor metadata, source status and evidence remain separate from
  reserved OKF metadata. Ticket concepts include `download_revision` and
  `downloaded_at` under `x_contextory`.
- A concept filename is `concepts/c-<hash>.md`, where the hash is SHA-256 of the
  UTF-8 JSON array `[connector, instance, immutableId]`. Mutable titles and keys do
  not determine paths. Comments have their own immutable identity.
- The root `index.md` has `okf_version: "0.2"`; directory indexes are navigation,
  not concepts. Relationships are ordinary Markdown links with explicit meaning.
- Only source-supported, available targets become local links. Missing, unresolved
  and inaccessible targets stay explicitly described, never invented placeholder
  facts. Previously converted concepts are refreshed as later batches add targets.
- Imported ticket status and comments do not prove human verification. Never add
  `verified` on that basis. Any later authorized inference must be distinguished
  from imported facts and remain draft, with inputs and method recorded.
- `contextory-pack.json` and content-addressed `evidence/` preserve exact exported
  versions. Private source envelopes support later updates and recovery; neither
  archive asserts live source completeness, freshness or permissions.
- The helper validates complete local links and read-back file hashes before
  source cleanup. It rejects unsafe paths, credentials, corrupt input and edited
  generated files. Attachment binaries are never fetched.
