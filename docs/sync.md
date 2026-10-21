# Bounded sync, resume, status, and pause

Issue #14 adds a noninteractive bounded scheduler over the durable state and
protected output writer. The installed CLI works offline with the built-in
`storyboard-fixture` source and supports Jira with locally supplied email + scoped
API-token credentials. Jira sync/resume uses `CONTEXTORY_JIRA_EMAIL` and
`CONTEXTORY_JIRA_API_TOKEN` by default, or an optional custom environment reference, and
uses the authenticated connector with `JiraSyncSource` and `runSync`. See
[Jira authentication](jira-authentication.md). Live acceptance remains unverified.

## Commands and limits

```sh
contextory init --connector storyboard-fixture --output knowledge
contextory sync --batch-size 1 --json
contextory status --json
contextory pause
contextory resume --repetitions 5 --max-tickets 50 --json
```

Use `--config PATH` on every command when selecting a nondefault configuration.
Output/runtime paths remain relative to that file, including from another cwd.
The synthetic demonstration has three tickets. An unrestricted default sync
finishes with three current records and no credentials or network access.
Missing fixture fields/collections remain explicit coverage facts in its export;
they are not fabricated as empty source content.

`sync` continues an unfinished discovery or starts another scan after the last
scan completed. `resume` continues the durable queue/cursor, clears an explicit
pause, and does not start another completed scan. `pause` writes a durable request
without taking or stealing the active run's lease. The owner checks it between
items. It does not kill an in-flight source request or interrupt a synchronous
output transaction. `status` reads atomic checkpoints and reconciliation metadata
without mutating them; during an active run it conservatively avoids claiming
verified completion. A pause stays in effect until `resume`, including across
process restarts. `sync` while paused performs no new source work.

Each invocation uses the configuration's limits unless explicitly overridden:

- `--batch-size N`: 1..100 items per scheduler batch/source page; default 50.
- `--repetitions N`: 1..10000 scheduler batches; default 1. A discovery page that
  yields no eligible work still consumes a repetition, preventing empty-page loops.
- `--max-tickets N`: 1..10000000 item attempts, including failures and cache
  hydration; default 1000. Discovery requests never exceed the remaining item
  allowance. A previously cached staged result can finish without another read.
- `--max-duration-seconds N`: 1..604800 seconds; default 300. Network waits receive
  an abort signal and are raced against the deadline. Monotonic time is checked at
  item/page boundaries even when immediately resolved promises starve timers.
  A synchronous filesystem transaction already underway finishes its safe boundary;
  this is not a promise to preempt a blocked OS call.

These limits bound one invocation rather than silently shrinking configured
scope or discarding the remaining queue. A partially enumerated source can contain
more work than its currently known pending count. No background process or quota
reservation continues after the command returns. Source adapters can have their
own bounded request retries in addition to these item-level limits.

## Exit codes and progress

- `0`: sync/resume is complete or its only remaining work is safety-blocked, or a status/pause/config
  command completed. A successful `status` exit does not itself mean sync is current;
  inspect its `status` field. Safety-only warnings also keep `status: "incomplete"`;
  exit zero is not proof of complete coverage.
- `3`: safe incomplete sync: bounded work remains, a pause/signal/deadline stopped
  work, source discovery is incomplete, retries are pending/exhausted, reconciliation
  has unresolved candidates, or protected output conflicts need attention.
- `2`: command/configuration/setup/safety failure. Preserve runtime files and
  resolve the reported fixed error before retrying.

`--json` prints one versioned final object to stdout, suitable for scripts. Text and JSON
include pending/current/changed/failed/conflict counts, discovery coverage,
processed attempts, batches, active processing count, and reconciliation status.
A failure exposes only an opaque SHA-256 identity reference, a fixed failure code,
attempt count/limit, retryable/exhausted flags, and an optional next-retry time.
Neither final status format includes source identities, display keys, titles, query text,
paths, raw exceptions, API cursors, credentials, or source bodies. Counts apply to
the configured connector/instance; `retainedFromOtherSources` reports retained
historical records without allowing an unrelated unfinished source to prevent this
source's completion. Output-file conflicts remain globally protected.

Live `sync`/`resume` activity is written to **stderr**, including with `--json`.
It names authentication, recovery, discovery, ticket reads, comments, relationships,
safety validation and output phases. Known ticket keys are displayed only if they
match the bounded ASCII issue-key format; unavailable or invalid keys are not
printed. No titles, descriptions, comment bodies, URLs, paths or credentials are
included. Treat terminal logs containing ticket keys as potentially confidential.
Slow asynchronous operations emit a heartbeat every five seconds; phase changes
are immediate and duplicate page notifications are suppressed. A synchronous
filesystem/CPU operation can block heartbeats until it returns, but its phase is
announced before it begins. Timers stop when the command finishes.

A `committed` activity means a verified output receipt was recorded. `staged`
means validation/cache succeeded but output still awaits required baselines; it
is not completion. Discovery may not yet know a ticket key. Shared bundle/storage
errors are not misleadingly assigned to the last ticket. Per-ticket errors name
only the safely validated key when known.

A candidate rejected by the content safety policy emits a `safety-blocked`
warning with its ticket key and fixed reason/field categories. That entire ticket
and its comments are skipped, unsafe bytes are not cached or exported, previous
published ticket/comment bytes at the time of rejection remain pinned against
later sibling exports, and other tickets continue. Earlier healthy transactions
are not rolled back. Portable manifests and archives remain consistent with the
preserved bytes. The final object adds
`safetyBlocked` (also included in `counts.failed` for compatibility). Such records
remain incomplete and non-auto-retryable, rather than interrupted or current.
A fully covered run with only safety blocks reports `reason: "safety-blocked"`
and exits zero with warnings. Limits, partial discovery, real failures, conflicts
and unrelated reconciliation problems retain their nonzero exit behavior.
After reviewing/fixing source content or installing an applicable policy correction,
use explicit `--retry-failed`, or allow a newly discovered revision to trigger a new
attempt. Unchanged resume does not repeatedly
fetch a blocked record or consume its retry budget. Runtime state is not reset.
Authentication, network, filesystem and unknown errors are not downgraded.

Jira comment collection follows every bounded pagination page before validation
or export; a partial/failed page is a real retrieval failure, not a partial
successful comment export. A safety block in any comment skips the whole ticket.

The library's `onProgress` callback receives the same sanitized structure between
items. An optional `onActivity` callback provides phase/ticket events. The CLI's
programmatic `run` accepts `writeProgress` for streaming; without that sink it
returns only its final stdout/stderr result and does not retain a progress log. `counts.conflicts` currently describes protected generated-output conflicts;
it does not claim that later human review/decision workflows are implemented.

## Failures and retry policy

`--max-attempts N` accepts 1..100 consecutive attempts for unchanged failed work
(default 3). `--retry-delay-seconds N` accepts 0..86400 seconds (default 30). The
latest policy persists across resume. Each eligible identity is attempted at most
once per invocation. Waiting is not hidden in the CLI: resume after its reported
retry time. Exhausted and nonretryable failures remain visible and preserve any
last successful export. `--retry-failed` explicitly resets that failure budget
and requeues failed records after the underlying problem is resolved.

A genuinely newer discovered timestamp or changed known hash resets that item's
failure budget. An older/equivalent timestamp, absent descriptor metadata, repeated
scan, or process restart does not. If an adapter cannot expose revision metadata,
unknown changed work may need `--retry-failed`. Reappearance of a previously missing
reconciliation candidate is fresh evidence and restores its eligibility. Failures
in one source record do not prevent eligible siblings from being processed.

Transient/incomplete Jira comment or relationship retrieval is a failed refresh,
not permission to replace previous child evidence with an incomplete snapshot.
Structural unsupported/unconfigured source facts remain explicit coverage states.
An uncertain local persistence/output error stops the run rather than allowing
another item to write through a pending journal or poisoned lease.

## Durable ordering and crash recovery

Operational metadata stays in `.contextory/state/checkpoint.json`: discovered
identities, status, source metadata, retries, and verified successful receipts.
The separate `.contextory/state/sync-control.json` contains the source/field-binding
hash, scan ID, private opaque cursor/checkpoint, bounded retry ledger, and staged
cache references. API pagination cursors never enter the metadata-only state
checkpoint or diagnostics. Cursors up to 3,000,000 characters are supported for
Jira's bounded deduplication envelope; source checkpoints are limited to 65,536.

Normalized source bodies live separately under `.contextory/cache/snapshots/`,
using identity/content-hash filenames. They are private, ignored, mode-0600 files,
not metadata-only checkpoint content. Validation and credential screening occur
before caching; linked paths and hard-linked files are refused. Private data uses
the same bounded file reads, temporary-file writes, fsync, atomic rename, and
platform limitations as the state store. Never publish or attach this directory.

For every page, descriptors and refresh work become durable before its opaque
cursor advances. For every item, an attempt is durable before reading. Validated
normalized content is cached before writing. The protected writer stages and
recovers the complete output transaction; only its verified receipt advances the
successful checkpoint. A crash after cache/output completion can therefore replay
staged work without refetching already successful siblings or losing queued items.
No partial retrieval or missing scan item deletes output or history.

SIGINT/SIGTERM request a safe stop, persist interrupted work, release locks when
possible, and return incomplete status. After a hard crash/SIGKILL, locks remain:

```sh
contextory resume --recover-locks --json
```

This only recovers a verified dead owner on the same machine. Live, uncertain,
remote-host, malformed, or reused-PID locks fail closed. Do not run competing
recoveries. Corrupt state requires explicit `--recover-last-good`; it preserves
bad bytes and restores only a validated backup. Corrupt control/cache/reconciliation
files are never automatically deleted or silently reset. Keep them and restore a
known-good copy or inspect them locally. Windows process-crash recovery is tested;
power-loss durability remains filesystem-dependent because Node does not expose
portable directory flushing there.

## Complete navigation and snapshot preservation

Every output update renders the available successful cached inventory plus validated
staged changes. This keeps source/project indexes cumulative and lets relationships
become local when their target arrives in a later batch. Only successfully processed
records are included in a completion receipt. A failed refresh continues to render
its previous successful snapshot, so later sibling exports do not erase evidence.
Normalized relevant-content hashes are independent of derived navigation and
observation timestamps. Timestamp-only source updates can advance verified source
metadata without rewriting knowledge bytes or file mtimes.

Existing snapshot-export output predating this cache is supported. The scheduler
hydrates all missing successful baselines for the selected source across bounded
runs, retains those candidates durably, and makes no replacement until that
baseline is available. It then commits the hydrated records together. A failed
hydration preserves all earlier output and successful history. A historical source
instance without a cache cannot be read through another selected source: its old
files remain protected on disk, but are not included in newly rendered navigation
until it is selected and hydrated. No automatic historical deletion or adoption
of human-authored files occurs.

Changing source scope/field mapping invalidates the private binding for resume
and status. Run `sync` to start the new scoped discovery while retaining history.
`--reconcile` explicitly starts a fresh full enumeration, including with `resume`;
it clears the old page cursor before changing the source's full-scan policy.
Periodic authoritative reconciliation and missing-item uncertainty are described
in [reconciliation](reconciliation.md).

## Library API

`src/sync/index.ts` exports `runSync`, `FixtureSyncSource`, `SyncSource`,
`SyncSourceError`, `readSyncStatus`, `requestPause`, and `formatProgress`.
`runSync({ root, config, source, mode, limits, retry, signal, onProgress })` requires
an initialized config directory and a source whose connector/instance match.

A source implements bounded metadata discovery and single-identity hydrated reads.
Discovery receives an opaque page cursor, optional prior source checkpoint, page
size, forced-full flag, and abort signal. It returns descriptors, the next cursor,
coverage, discovery mode, and optionally a final source checkpoint. The scheduler
persists a new source checkpoint only at a complete final page after the discovered
queue is durable. Read failures remain queued independently. The source owns API
pagination and authentication; the scheduler never interprets vendor cursors or
retrieves attachments. See [incremental Jira](incremental-sync.md) for the injectable
Jira adapter and timestamp blind-spot compensation.
