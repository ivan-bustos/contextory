# Normalized knowledge export (#13)

`renderNormalizedBundle(tickets, { snapshotAt })` in `src/export/normalized.ts`
projects explicitly supplied normalized tickets into a deterministic in-memory
bundle. `exportNormalizedSnapshot(tickets, options)` in `src/export/snapshot.ts`
connects that producer to durable discovery, recoverable output and successful
checkpoints. Neither API performs network requests or configures authentication.

This reusable export implementation also supports the [bounded sync](sync.md),
[incremental retrieval](incremental-sync.md) and [reconciliation](reconciliation.md)
layers implemented in #14–#16. The Jira CLI uses local API-token setup; a complete
live export release remains gated by #17 account acceptance.

## Call contract

Initialize a workspace using the existing config API or `contextory init`, then
supply a `NormalizedTicket[]` from an authorized connector read or local fixture.
The writer accepts the initialized `config`, its absolute `root`, a stable
`snapshotAt`, and an `exportedAt` run timestamp. Source URLs are cited but never
fetched. All source content remains local; there are no AI or Git operations.

```ts
import { exportNormalizedSnapshot } from './dist/export/snapshot.js';

const result = exportNormalizedSnapshot(tickets, {
  root: workspaceRoot,
  config,
  snapshotAt: '2026-10-09T14:00:00Z',
  exportedAt: '2026-10-09T14:05:00Z',
});
// result.status: written | unchanged | conflict
// result.conflicts: generated-relative paths to preserve and review
```

The caller must check `status`; a conflict is not a successful export. A failed
write throws a payload-free diagnostic and leaves private recovery data. A rerun
finishes an existing transaction before discovering newer source work. After an
actual process crash the operator must explicitly recover a verified abandoned
run lock; live or uncertain locks are never stolen. See [state](sync-state.md)
and [output recovery](output-recovery.md).

## Representation and navigation

- Ticket/epic/subtask concepts preserve immutable source identity and imported
  status separately from OKF status or verification. Jira hierarchy level and
  explicit subtask metadata determine kind; localized issue-type names do not.
- Descriptions and mapped acceptance criteria have distinct sections. Missing,
  unconfigured, inaccessible, partial and known-empty fields remain explicit.
- Each comment is a separate stable concept with original body, source URL,
  author, timestamps, version/hash evidence and a link back to its ticket.
  A later comment is never silently considered the authoritative requirement.
- Attachments are metadata and source links only; content is not downloaded.
- Relationships retain type, original label, direction and source metadata.
  Only targets actually in the supplied inventory become local links. External,
  inaccessible and unresolved references remain explicit, with no placeholder
  source records. `externalTargets` may provide known external/inaccessible
  inventory; it cannot invent local concepts.
- Source-instance and project indexes form a navigable hierarchy. Source paths
  hash the connector+instance; project paths use source project ID. If no stable
  project ID exists the ticket appears in an explicit unassigned group.
- Concept filenames remain the pinned profile's full SHA-256 identity paths.
  Renamed keys/titles/projects and changed parents do not relocate a concept.
  Comment IDs use a namespaced encoded ticket/comment ID pair, with collisions
  rejected rather than silently overwritten.

All generated internal links are document-relative, so ordinary Markdown viewers
can navigate after moving the entire generated bundle. No local machine path,
private state path or credential reference is emitted into knowledge. The output
passes the pinned OKF producer-profile validator and a stricter zero-link-warning
gate. Unsafe or dangling imported Markdown links fail the export for explicit
review, rather than being followed or silently removed. Remote URL accessibility,
HTML anchor destinations and remote fragment existence are not checked.

## Determinism and evidence

Input ordering, object-key ordering and retrieval observation time do not change
managed files. Source update time, then creation time, provides `generated.at`.
When neither exists the caller must retain the same explicit `snapshotAt` for
that snapshot; no wall clock is implicitly inserted. Runtime `exportedAt`, retry
metadata, transaction IDs and checkpoints live only in ignored private state.

Source evidence includes its immutable subject, source version, canonical content
hash and URLs. The observation timestamp is deliberately omitted from managed
concepts to avoid churn; the normalized caller input still retains it. Ticket
checkpoint hashes cover its rendered concept and all retrieved comment concepts.
The portable evidence archive described below preserves exact exported versions;
human decision reassessment remains later work.

Obvious credential-bearing metadata, private keys, authorization material and
credential URLs are rejected without echoing source values. Ordinary Basic-auth
discussion in description, acceptance-criteria and comment prose is not itself a
credential. Encoded Basic username/password payloads and explicit Authorization
headers remain blocked; this distinction does not relax Bearer, literal code,
HTML or metadata screening. This is a defensive
boundary, not an assurance that arbitrary prose contains no confidential data.
Export only source scope that the user has authorized for the selected local
repository. Human notes remain in the separate configured notes directory.

## Portable evidence archive

Every normalized render adds `contextory-pack.json` and content-addressed JSON
records in `evidence/`. The manifest lists the current Markdown inventory and
exact UTF-8 SHA-256 hashes. Each archive record preserves validated concept bytes,
its immutable identity path and a digest distinct from the source evidence hash.
Archive records participate in the same recoverable output transaction and remain
when current concepts change or disappear. The disposable local retrieval index
rebuilds from these portable records, never from private cache state.

`x_contextory.passage_sections` records exporter-owned UTF-8 byte ranges relative
to the concept body. It preserves exact source-field boundaries even when imported
Markdown contains headings resembling exporter navigation. The archive preserves
exported Markdown, not a claim of byte-identical raw source JSON/ADF. Current
membership is local snapshot membership; remote freshness, scope and permission
remain unknown. See [local retrieval and evidence](retrieval.md) for citations,
limits, portability, historical retention and legacy-pack boundaries.

## No absence-based deletion

The writer applies managed-file upserts and retains previously managed files
omitted by a newer snapshot. Omission might mean partial retrieval, a changed
scope or loss of access. It is never treated as proof of deletion. Current indexes
represent the supplied snapshot; retained older concepts may no longer be linked
from those indexes. The [reconciliation/status policy](reconciliation.md) requires authoritative
complete source scans before reporting conservative missing candidates. Portable
retrieval does not infer that private policy state from omitted files.

## Verification

`npm run check` includes committed golden bundles, pinned profile/link checks,
cross-project/source cycles and self-links, key/parent/project changes, explicit
external/inaccessible references, source-linked comments, unchanged bytes/mtimes,
a moved-bundle navigation test, credential URL screening, human-edit preservation,
and crash/restart integration before/after output and checkpoint transitions.
All fixtures are synthetic and tests require no Jira or AI credentials.
