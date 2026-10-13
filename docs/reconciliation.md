# Conservative scope reconciliation

Issue #16 adds full-scope membership accounting alongside bounded sync (#14) and
incremental Jira discovery (#15). Incremental feeds cannot prove that an old item
was deleted or that a user still has access to it. Reconciliation periodically
re-enumerates the configured source scope, compares immutable identities with
durable state and the managed output inventory, and queues drift for inspection
or refresh. It never removes generated source knowledge or handwritten notes.

## Explicit and periodic operation

The reusable API is `src/reconciliation/index.ts`:

```ts
const reconciliation = new ReconciliationManager({ root, config, store });
const due = reconciliation.isDue({ intervalSeconds: 86400, force: false });
reconciliation.startScan(scanId);
reconciliation.observe(scanId, page.items);
// Only after the authoritative final page of the full selected scope:
reconciliation.finish(scanId, { complete: allPagesHadCompleteCoverage });
```

`store` is the active `RunStateStore` lease. Recover any pending output transaction
before opening the manager. The scope fingerprint includes connector, immutable
source instance, scope kind, and exact scope expression. Display keys, titles and
mutable site URLs are not identities. Neither the raw scope expression nor source
bodies are written to reconciliation metadata.

`isDue()` defaults to 86,400 seconds since the last complete authoritative scan.
The interval is configurable from 1 through 31,536,000 seconds. `force: true`
requests an explicit full scan. A missing full-scan receipt, changed scope,
unfinished or partial scan, or clock regression also makes reconciliation due.
An incomplete attempt does not postpone the next full scan. The fixture sync CLI
exposes explicit `--reconcile`; interval policy is currently configured by library
callers with `isDue({ intervalSeconds })` and the Jira sync source
`fullReadIntervalMs` option. No live Jira CLI scheduling is claimed. See
[bounded sync](sync.md) and [incremental detection](incremental-sync.md).

The caller performs bounded network discovery using its existing page-size,
ticket, repetition and duration limits. It persists each page with `observe()`
before advancing its adapter-owned pagination cursor. This API does not start an
unbounded second source traversal. A paused or budget-limited scan remains active;
subsequent invocations reuse its scan ID and already observed membership. Only
full enumeration uses these hooks: an incremental changed-item list cannot become
an authoritative membership scan, even when that list's pagination is complete.

Call `finish(..., { complete: false })` after a final page with partial coverage,
or an abandoned failed enumeration. Do not call complete merely because a budget
ended or a request returned no items. A final page must explicitly end pagination.
The engine may keep a failed resumable scan active instead. Both states prevent an
aggregate current claim. Starting a fresh scan discards the old partial membership
rather than merging unrelated traversals into a fictitious complete scan.

## Completion and drift

`observe()` validates and durably discovers source descriptors. Identical
repeated pages are idempotent. Conflicting metadata for one immutable identity
across pages makes the whole enumeration non-authoritative; the caller's final
`complete: true` cannot override that inconsistency. A foreign source-instance
identity is rejected. Full observations can requeue records whose source metadata
changed; orchestration also refreshes full-scan members so timestamp-blind comment
or relationship changes can be found by their normalized content hash.

`RecoverableOutputWriter.inventory()` is a read-only inventory using the writer's
existing protected path, manifest schema/checksum and file-hash validation. It
returns only root-relative paths and expected/actual hashes, never file content.
Reconciliation compares each historical successful export with that inventory:

- New identities and unfinished state need verified exports.
- Missing or untracked exported paths are drift, not evidence of source deletion.
- Modified managed files are human-file conflicts, not overwrite permission.
- A modified supporting file or index invalidates the aggregate output inventory.
- Unknown/unowned files are never adopted or removed.

Drift invalidates relevant current checkpoints via `store.requeue(identities)`.
By default this method changes only current records to changed; pending/failed
work, retry information and historical successful export metadata remain intact. A newly reappeared missing candidate is
positive evidence for a fresh attempt: reconciliation explicitly revives that
record with `requeue(identities, { retryFailed: true })`, clearing its old failure
while preserving historical exports and lifetime attempt counts. It returns the
reappeared IDs from `observe()` so the scheduler can reset their per-revision retry
budgets. Unrelated unchanged failures retain their previous bounded retry policy.
Requeue cannot fabricate successful output or delete records. The protected writer still
requires deliberate human resolution of a modified/deleted managed file before
it can export again. Reconciliation does not bypass that protection.

`summary()` reports coverage (`never`, `scanning`, `partial`, `complete`), missing
candidate count, drifted record count, local conflict count, scope change and the
last complete scan time. `current` requires complete authoritative membership,
no missing candidates, no unfinished source work, and a verified local inventory.
`readReconciliationSummary({ root, config, state })` provides safe read-only
status without taking the writer lease. It never returns current while a run is
active, output replacement is in progress, or the supplied checkpoint/receipt
changes during inspection. A closed stable run also receives local file-hash
verification, so status can detect generated-file edits.

Per-ticket historical success alone is insufficient. A completed membership scan
can still have queued exports or conflicts and therefore not be current.

## Missing candidates, moves and reappearance

Only a complete authoritative scan can create or increase missing candidates.
Candidates retain immutable identity, scope fingerprint, first/last absence time,
observation count and a small evidence vocabulary:

- `not-returned`: search absence, with possible deletion, permission loss or scope
  exclusion. A completed empty search has the same ambiguity.
- `source-reported-missing`: an optional direct retrieval observation; a missing
  response still cannot distinguish deletion from access-filtered absence.
- `source-reported-inaccessible`: optional direct retrieval evidence of possible
  permission loss. It does not establish deletion.
- `scope-changed`: a new configured selection omitted a previously known record;
  possible movement/exclusion is called out, without asserting its exact cause.

`possibleMissingCauses()` exposes those distinctions. `recordMissingEvidence()`
can refine an existing candidate with direct retrieval evidence; the reconciliation
manager does not secretly issue broader queries or permission probes. An adapter's
reported deletion can be recorded as `source-reported-missing`; it never grants
cleanup permission. Repeated absence increases the observation count, not the
certainty that deletion occurred. Partial and failed scans retain existing
candidates but cannot add new ones from unseen items.

An observed identity clears its candidate immediately, even on a partial scan:
positive reappearance is useful evidence without a complete negative search.
The record is refreshed under the same immutable identity and deterministic output
path. A moved issue or changed display key does not create a second concept.
Narrowing/changing scope retains old state, successful exports and notes, and
requires a fresh authoritative scan. Other source instances are never marked
missing by this scope. No supported operation automatically tombstones or deletes
an exported concept; cleanup is a separate deliberate decision.

## Durability and limits

The private receipt is `.contextory/state/reconciliation.json`, with
`schemaVersion: 1`; its prior valid bytes are retained in
`reconciliation.last-good.json`. Active scan membership and missing candidates are
metadata-only. Pagination cursors remain in the separate sync run-control file.
The existing exclusive state/output run lease protects every operation. Each
replacement uses a bounded private file, fsync, atomic rename and directory flush
with the same documented platform limits as [sync state](sync-state.md).

`startScan`, repeated pages and completion of the most recently finished scan ID
are idempotent across restarts. Queue invalidation occurs before a complete receipt
is committed, so a failed receipt write cannot erase pending work. A persistence
failure poisons the manager: stop and reopen the run. Corrupt, newer or linked
receipt files fail closed without reset. A missing active receipt with a retained
backup also requires inspection. Existing bytes are preserved for deliberate
recovery; no automatic downgrade, empty reset, deletion or note modification is
performed. A pending output journal blocks inventory inspection until recovered.

Source systems need not provide snapshot-isolated pagination. Complete means every
page in the configured enumeration reported complete coverage and terminated
normally, not that the source could not change during that interval. Conflicting
duplicates explicitly downgrade coverage, and absence remains a candidate even
when pagination appears stable. The receipt is not a deletion certificate.

`tests/reconciliation.test.ts` covers resumed bounded scans, complete/partial/failed
coverage, periodic policy, conflicting duplicates, instance isolation, changed
scope, missing candidates, reappearance, display-key moves, local file/index drift,
preserved originals/notes/history, corrupt and future receipts, lost receipt with
backup, symlink/hardlink refusal, lease closure and persistence failure. Existing
state/output tests exercise the underlying atomic replacement and recovery rules.
