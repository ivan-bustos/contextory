# Relationships and stable source identity

Contextory stores relationships as ordinary typed edges, independent of folders
and a graph database. Each edge identifies its source ticket by the exact
`(connector, instance, immutableId)` tuple. It retains a normalized `kind`, the
original source `sourceType`, `direction`, optional exact source `label`, source
URLs, and allowlisted vendor metadata. An issue-link ID is retained when supplied.
No hierarchy, mutable issue key, title, or project name participates in a ticket's
identity or filename.

## Jira mapping

`JiraConnector.listRelationships` reads the source issue's `parent`, `subtasks`
and `issuelinks` fields through the existing authenticated, source-bound GET issue
operation. It never follows a linked issue, expands the configured scope, or
downloads attachments. Relationship fields are one bounded snapshot with no
continuation cursor. The generic page-size option is validated but does not split
these unpaginated source fields. At most 10,000 edges are retained; truncation is
reported as partial coverage.

- `parent` becomes a `parent` edge from the current issue to its parent. If the
  supplied parent issue type has `hierarchyLevel: 1`, it becomes an `epic` edge.
  The original source type stays `parent`. Renamed/localized issue-type names
  alone are never used to infer an epic. No parent field, or `parent: null`, means
  no parent in this requested Jira snapshot.
- `subtasks` entries become `subtask` edges from the current issue to each child;
  their original source type is `subtasks`.
- Parent, epic, and subtask field references are `outbound` relative to the current
  issue. This describes which issue the field references; it does not reverse or
  relocate the current ticket's identity.
- `issuelinks` entries become `issue-link` edges. `inwardIssue` maps to `inbound`
  and the exact `type.inward` label; `outwardIssue` maps to `outbound` and the exact
  `type.outward` label. `sourceType` preserves `type.name`. The type ID, name, both
  end labels, source field and selected end are retained in vendor metadata.
  Unknown and symmetric types keep their original wording and direction. Labels
  are not interpreted as proof of blocking, verification, or other semantics.
- The optional programmatic `epicLinkField: "customfield_123"` adapter/normalizer
  option supports explicitly configured legacy Epic Link snapshots. Field names
  and common tenant-specific IDs are never guessed. The modern `parent` field is
  the default; the current shared configuration and CLI do not expose the legacy
  option. Parent and legacy references are both retained if both are supplied,
  including disagreement between them.

These mappings follow Atlassian's [issue-linking model](https://developer.atlassian.com/cloud/jira/platform/issue-linking-model/)
and [migration to parent fields](https://community.developer.atlassian.com/t/deprecation-of-the-epic-link-parent-link-and-other-related-fields-in-rest-apis-and-webhooks/54048).
Jira remote-link URLs are not a source identity and are not imported by this
operation. Cross-source relationships are supported by the provider-neutral
model when an adapter actually supplies a different connector/instance tuple.

Relationship URLs are reconstructed from the configured HTTPS site origin and
source IDs. `Relationship source` identifies the issue or issue-link evidence;
`Relationship target` identifies the linked issue, when an ID or source key is
available. Raw `self` URLs, transport headers, and credentials are not copied.

## Explicit target resolution

An edge target is either a complete immutable `SourceIdentity` or an
`UnresolvedRelationshipTarget` with `state: "unresolved"`, connector, instance,
optional display key, and a diagnostic. A key-only or hidden target is retained
without inventing an immutable ID. There is no placeholder ticket or synthetic
local file for an unresolved reference.

`createRelationshipResolver(inventory)` provides a provider-neutral, read-only
resolution function. Inventory entries identify actual known records, an optional
current nonempty display key, and optional `local`, `external`, or `inaccessible`
state (`local` is the default):

- An immutable target resolves only by its full exact source tuple. Project names
  and mutable display keys do not affect it. The same numeric ID in another
  instance or connector is a different target.
- A key-only reference resolves only when exactly one supplied entry has that
  exact current key in the same connector and instance. Missing or ambiguous
  matches remain unresolved. No historical aliases, case folding, external
  lookup, or key-derived identities are invented.
- Only an inventory entry declared local becomes a local link. A missing
  immutable target becomes `external`, with a diagnostic that its scope and
  accessibility are unknown. Absence is never treated as deletion.
- Explicitly external or inaccessible entries retain that state, including for
  key-only matches. Inaccessibility is reported only when the caller supplies
  that knowledge; a missing record alone cannot prove it.

The resolver copies inventory identities and returns fresh identities. Duplicate
immutable inventory identities fail instead of selecting a winner. It performs
indexed lookups, without following hierarchy edges. Cycles and self-links therefore
remain valid source facts and cannot cause recursive export or nested paths.

## Coverage, output, and verification

Missing or malformed `subtasks`/`issuelinks` arrays are partial coverage, not
known-empty arrays. A missing relationship fields object is unavailable. Malformed
target references stay explicitly unresolved. Missing link types/labels,
contradictory end types, repeated IDs, dropped malformed rows, and truncation carry
diagnostics. Exact duplicates are omitted with a partial-coverage diagnostic;
conflicting records sharing an issue-link ID are retained. Permission failures
remain inaccessible retrieval results and never imply an empty relationship set.

The [OKF profile](okf-profile.md) gives every source concept its immutable
identity-derived path. A key rename or parent move updates content and edges at
the same path. The exporter must preserve kind, original type/label and direction
in prose and retained metadata, render only supplied local targets as local links,
and identify external, inaccessible or unresolved targets explicitly. No target
is materialized merely to satisfy a link.

`tests/jira-relationships.test.ts` covers typed normalization, original labels and
directions, unknown types, explicit legacy configuration, missing/hidden targets,
malformed and duplicate data, bounded snapshots, source-bound requests, denied
access, same/cross-project/source resolution, ambiguous keys, parent/key changes,
cycles, and self-links. All fixtures are synthetic and require no live Jira
credentials or network access. Run the repository's `npm run check` for complete
regression and packaging verification.
