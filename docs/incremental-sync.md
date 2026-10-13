# Incremental Jira discovery and relevant-content decisions

`JiraConnector.discoverChanges` provides fixture-tested `updated-since` discovery.
`JiraSyncSource` connects it to the bounded sync engine. These are reusable APIs;
they do not add live Jira login, app registration, or deployment to the CLI.
No live Jira tenant or credentials were used to verify this implementation.

## Discovery and durable checkpoints

- An initial scan uses the exact configured project/JQL scope, including its
  original ordering. Each result is an immutable issue identity, never a display
  key promoted to an identity. Jira discovery does not emit deletion events.
- An incremental scan wraps the configured predicate and appends an inclusive
  `updated >=` lower bound. The default overlap is five minutes; the injectable
  range is one minute through twenty-four hours. This intentionally rediscovers
  equal-timestamp records and late-indexed updates within the overlap.
- A quote-, escape-, nesting-, and bracket-aware scan separates a trailing
  top-level `ORDER BY`. Only a validated field-ordering suffix is replaced by
  `ORDER BY updated ASC, key ASC`; predicate text and OR precedence are preserved.
  Ambiguous syntax fails before requesting a potentially broader search. An
  explicit full scan still uses the original JQL unchanged.
- Bounds use unquoted epoch milliseconds, avoiding account/server timezone
  assumptions and minute truncation. Jira documents this numeric date syntax in
  its [JQL updated-field reference](https://support.atlassian.com/jira-software-cloud/docs/jql-fields/).
- Page cursors bind the source instance, site, exact scope, field configuration,
  overlap, initial checkpoint, scan-start time and pagination state. They can be
  resumed in a fresh adapter. They expire after twenty-four hours. Invalid,
  expired, foreign, or differently configured cursors fail closed.
- Only a final, complete discovery page offers a new checkpoint. Its timestamp
  is the beginning of the scan, not the last returned issue or the time the last
  page finished. Intermediate, malformed, changing, or failed pages cannot move
  it. A failure in the middle is retried from the retained page cursor.
- The sync engine must retain every discovered identity and requeue its detail
  work before durably storing a page cursor or final checkpoint. A checkpoint
  means discovery was durably retained, not that all ticket exports succeeded.
  Failed detail/comment/relationship work remains separately retryable.

`JiraSyncSource` adds a bounded opaque checkpoint and cursor envelope. The
committed checkpoint is passed unchanged through all pages of a scan. Its mode
is fixed for that scan even when a complete-read deadline passes between pages.
Changing the source configuration, checkpoint input, or explicit full-scan flag
cannot silently reuse a page cursor from a different scan.

## Timestamp coverage: what is and is not established

The official Atlassian documentation was checked on 2026-10-13:

- The [enhanced issue-search reference](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/#api-rest-api-3-search-jql-post)
  explicitly warns that recent updates may not be immediately searchable. Its
  `reconcileIssues` option provides stronger consistency for known IDs; it does
  not supply unknown changes or a deletion feed. This adapter does not claim a
  bounded indexing delay or transactional search snapshot.
- The [comment API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)
  exposes current comments with their own creation/update timestamps and
  separate update/delete operations. The documentation does not establish that
  every comment edit or deletion advances the issue's searchable `updated`
  field. Returned comments are filtered by visibility permissions; a smaller
  retrieved set therefore cannot prove deletion.
- The [issue-link API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-links/)
  describes link creation and deletion without promising an issue-update
  timestamp change on every affected endpoint. No such guarantee is assumed
  for issue links, parent/subtask edges, or configured legacy epic links.
- Atlassian's [comment history feature request](https://jira.atlassian.com/browse/JRACLOUD-94821)
  documents that the issue History tab does not provide comment edit/deletion
  history. This implementation does not treat issue changelog polling as a
  substitute for reading comments.

Consequently, `capabilities.changes` is explicitly partial even when a particular
discovery page is complete. Timestamp filtering is a performance optimization,
not a completeness or deletion proof. An overlap cannot repair unbounded search
lag, changes whose issue timestamp does not move, or issues leaving a JQL scope.

## Required complete-read compensation

On the first scan and at least once per twenty-four hours of invoked syncs,
`JiraSyncSource` performs a full membership discovery. The interval can be
shortened to one minute, but cannot be disabled or extended beyond a day.
Explicit reconciliation forces a full discovery sooner. This is checked when a
sync runs; it is not a background scheduler and does not run while the program
is stopped.

Every discovered issue is queued again regardless of its timestamp. Each read
fetches description, configured acceptance criteria, status and attachment
metadata, drains all comment pages, and retrieves current relationship fields.
Comment or relationship collection failure makes the ticket retryable instead
of exporting a partial replacement as current. Missing/unconfigured source
fields retain their explicit normalized states.

This path detects comment body edits, changes in the current visible comment
set, and relationship changes even when the issue timestamp stays identical.
Description, acceptance-criteria and status changes are also compared from
normalized values; the timestamp is never used as proof of unchanged content.
Changes in membership or visibility go through conservative reconciliation.
Missing issues, missing comments, and 403/404 responses are not promoted to
authoritative deletion, and historical local evidence is not silently purged.
The scan timestamp records when full discovery started; pending failed reads
remain durably queued after discovery advances.

Change discovery also requests the issue's `updated` field as optional revision
metadata in the same search page. A valid normalized timestamp is durably queued
with the identity, allowing the engine to reset an exhausted retry budget when
a changed source revision is discovered. Missing or invalid timestamps fall back
to identity-only discovery; timestamps are not required to retain the work.
Use the explicit `--retry-failed` option for exhausted work without a newly
observed revision, including comment/link-only changes without an issue timestamp
advance. Such tickets remain failed/incomplete until a successful read and
verified export receipt; a periodic scan does not falsely mark them current.

## Relevant normalized hash

`normalizedRelevantContentHash` is independent of rendering and local inventory.
It includes identity, display key/title, description, acceptance criteria,
source status, creation metadata, provenance links, normalized comments,
relationships, attachments, vendor facts, and field/collection coverage states.
Collection and source-link ordering is normalized.

It excludes observation times, issue/comment updated timestamps, their derived
evidence/version hashes, and Jira's timestamp-derived comment `edited` flag.
The original evidence is still retained in each normalized snapshot. This hash
is a versioned processing decision, not a replacement evidence hash.

When a new read has the same relevant hash as a cached successful snapshot, the
engine keeps the previous published snapshot. Updated timestamps alone therefore
do not rewrite generated Markdown, while the latest discovery metadata can be
recorded privately. A changed normalized value or coverage state gets a new
hash and a validated, recoverable output transaction. Relationship resolution
can still change rendered links when other members of the local inventory change.

## Verification

Synthetic tests cover equal timestamps across pages, late overlap discovery,
middle-page failure and fresh-process resume, partial-page checkpoint rejection,
source/scope/overlap bindings, quoted/nested custom JQL and guarded ordering,
clock rollback, automatic daily complete discovery, forced reconciliation,
comment/relationship retrieval failures, and timestamp-only versus substantive
normalized changes. They verify the chosen compensation behavior, not an
undocumented guarantee about Jira's live timestamp propagation.
