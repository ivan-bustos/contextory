# Contextory export profile 1 (issue #3)

Canonical source: [OKF v0.2, exact revision ad30107c31c06aec8a7d5636e0d1058118604e6f](https://github.com/GoogleCloudPlatform/open-knowledge-format/blob/ad30107c31c06aec8a7d5636e0d1058118604e6f/SPEC.md).
Do not silently follow upstream main. A specification change requires reviewing
this profile and its committed fixtures.

## Upstream requirements versus producer choices

OKF requires each non-reserved Markdown file to start with parseable YAML
frontmatter containing a nonempty string `type`. Its body is Markdown. Unknown
keys and types, missing optional metadata, missing indexes and broken links must
remain consumable. A bare `verified` mapping is equivalent to a one-element list.
`index.md` and `log.md` are reserved at every directory level; only the bundle-root
index may carry `okf_version` frontmatter. Log date headings use ISO calendar dates.
Optional timestamps use explicit offsets. An absent status means stable, not
human-reviewed; trust is derived independently from `verified`.

Contextory profile requirements are additional producer rules, not new OKF rules:
- `title`, `generated.by`, `generated.at`, nonempty `sources`, and `x_contextory`
  are required for generated concepts. `x_contextory.profile` is `contextory/1`.
- The extension retains source identity, kind, source status and vendor metadata.
  Vendor `status`, `type`, `verified` and unknown fields do not overwrite OKF keys.
- Unresolved conflicts and inferred content use `status: draft`. An imported Jira
  status remains `x_contextory.source_status`; Done never implies verified.
- `generated.by` identifies the exporter. Human decision authorship is recorded
  separately; recording a human decision never fabricates a verification event.
- No AI/provider call, state mutation, filesystem write or live connector exists
  in the profile reference producer. The complete normalized producer introduced
  by #13 is documented in [snapshot export](snapshot-export.md).

`validateBundle(bundle)` is the permissive consumer check.
`validateBundle(bundle, {profile:true})` adds the producer rules. Broken links are
warnings in both modes; consumers must not reject a conformant bundle for them.
A release/export completeness gate can separately require each warning be
resolved or documented as intentionally missing/out-of-scope/inaccessible.
Unsafe links are never followed and block the producer profile. The validator
operates on an in-memory bundle and does not read files or fetch URLs.

## Stable identity and safe filenames

Identity is the exact tuple `(connector, instance, immutableId)`. Encode its JSON
array as UTF-8, SHA-256 hash it, and use `concepts/c-<full-lowercase-hash>.md`.
The concept ID is that path without `.md`, as defined upstream. Titles, mutable
keys and project names never determine the filename; renaming a key does not
break links. Preserve the tuple in frontmatter to inspect the opaque filename.
Source adapters must supply a canonical, stable instance identifier and distinct
IDs for entity kinds (e.g. `comment:20001` versus ticket `20001`). Hashes are not
secrets or access controls. Duplicate identities fail rather than overwrite.
Generated names avoid OS-reserved names and path traversal. No filename is
constructed from source text. Bundle entry paths must be canonical relative
paths without traversal, backslashes, encoded separators or control characters.

## Representation and mapping

The committed synthetic golden bundle covers these mappings:

| Normalized concept | OKF type | Representation |
| --- | --- | --- |
| Issue | Ticket | Source URI, description/body, separate source status and retained fields |
| Epic | Epic | Ordinary concept; child links express membership |
| Subtask | Subtask | Stable parent identity and explicit parent link |
| Comment | Comment | Original body, immutable comment ID, author/times and source URL |
| Source snapshot | Evidence | Original observed content, source ID/revision/hash in retained metadata |
| Disagreement | Conflict | Both alternatives and their evidence; unresolved means no chosen winner |
| Human outcome | Human Decision | Explicit human actor, time, outcome, rationale and evidence |
| Machine hypothesis | Inference | Actor, method, input identities; visibly distinct from source facts |

All kinds use ordinary Markdown links. Relationship kind appears in surrounding
prose and `x_contextory.relations`; cross-project/source links use the same stable
identity scheme. Unknown relation names remain intact. Comment/evidence snapshots
must retain their source revision/content hash and original quoted content when
later reviews rely on them; mutable source URLs alone are not historical evidence.
The reference projection preserves these supplied fields but does not fetch or
invent versions. Operational checkpoints are implemented in #11; durable output
in #12 preserves the current imported evidence. Historical snapshot archival and
reassessment remain #19/#22.

`conflict.state` is unresolved/resolved. A resolved conflict must reference a human
decision; an unresolved one cannot claim one. Human decisions do not mutate source
facts or automatically resolve every disagreement they mention. Changed source
versions require reassessment rather than replacing old evidence silently.
AI/provider selection is not made by the synthetic inference fixture.

Acceptance criteria belong in the imported body with their source-field identity
retained in vendor metadata. Unconfigured/missing/inaccessible/empty states must
remain explicit in the normalized model and exporter (#5/#9/#13), not inferred by
this profile projection. Attachments are links/metadata, never downloaded here.

## Provenance, navigation and portability

`sources` holds origin and optional keyed sources. Body footnote labels join
`sources[].id`; source IDs are stable and unique. Sources may be absolute URIs,
bundle paths or upstream-allowed scope descriptors. Path-like provenance targets
are checked without treating arbitrary scope text as filenames. Absolute `/...`
Markdown links are bundle-root-relative per OKF, not machine-root paths.
Indexes have descriptive links and the root declares `okf_version: "0.2"`.
No local absolute filesystem path, cache, credential or runtime checkpoint belongs
in exported knowledge. Output may live inside a code repo or a standalone repo.

## Parser and round-trip contract

The reference implementation uses `yaml` (YAML core schema) plus unified,
remark-parse and remark-gfm for CommonMark/GFM links and footnotes. Duplicate
mapping keys, non-mapping metadata and unbounded aliases fail clearly. Unknown
ordinary metadata values survive parse/serialize/parse; frontmatter formatting
may normalize. Markdown bodies are preserved byte-for-byte. Link checks ignore
fenced/inline code and resolve reference links. They do not validate fragment
anchors, HTML links or remote URL accessibility. JSON-compatible producer metadata
is required; cyclic/non-finite or custom object values are rejected, not coerced.

## Verification checklist

Run `npm ci --ignore-scripts && npm run check` from a clean checkout.
- Compare golden generated files byte-for-byte with committed fixtures.
- Parse/serialize/parse each concept and compare metadata and body.
- Cover issue, epic, subtask, comment, evidence, cross-project/source relation,
  unresolved conflict, human decision and inference.
- Rename display key/title/project and verify the filename stays stable.
- Distinguish the same ticket ID across connectors/source instances.
- Preserve nested unknown vendor fields, including keys resembling OKF fields.
- Reject malformed YAML, duplicate keys, missing type, reserved concept names,
  unsafe entry paths and excessive aliases with explicit diagnostics.
- Tolerate unknown types, optional-family absence and broken links in consumer mode.
- Report unsafe links without following them; do not conflate missing with deleted.

Fixtures are fabricated, not private Jira exports. A synthetic second source is
not an implemented real adapter. This profile is implementation guidance under
#3; it does not close downstream exporter or review tickets.

## Additive portable evidence extension

Normalized exports additionally carry `x_contextory.passage_sections`: ordered
`section`, `startByte`, `endByte` records for exporter-created source sections.
Offsets are exact UTF-8 bytes within the parsed Markdown body, end-exclusive;
source headings remain inside their original field's span. Unknown profile
consumers may ignore this producer extension. Its absence does not make a generic
OKF concept invalid.

`contextory-pack.json` and `evidence/sha256-<digest>.json` are portable supporting
files, not extra Markdown concepts or changes to upstream OKF. They retain current
inventory plus exact versioned concept bytes for the [retrieval contract](retrieval.md).
An archive record is validated at its original concept path; relative historical
links do not imply that every former neighbor remains available.
