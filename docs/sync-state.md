# Durable, resumable sync state

Issue #11 implements the accepted local JSON choice in ADR 0001. The library API
is `src/state/index.ts`; no sync/status/resume CLI or live-service orchestration is
introduced here. This state is local operational metadata, excluded from generated
knowledge and npm packages. It contains no source descriptions, comments, raw HTTP
responses, credentials, credential references, arbitrary errors, or pagination
cursors. It is not a store for human decisions.

## Run lease and processing order

Initialize the configuration/layout first. Open
`RunStateStore.open({ root, config })`, and always call `close()` in a `finally`
block. The supplied root is the configuration directory, not an arbitrary later
working directory. A run exclusively owns both:

- `.contextory/state/run.lock`, protecting the state and private output journal;
- `<output.generated>/.contextory-run.lock`, protecting shared generated output
  even if a different configuration root points to the same directory.

Both locks use exclusive creation. The output writer requires the live run lease
and checks it during writes. Another run fails with `run-locked`; it cannot wait
indefinitely, share a checkpoint, or overwrite the current lock. Lock metadata is
limited to its version, process ID, local hostname, and a random nonce. Ownership
is checked before use/release. A removed/replaced lock stops the run, and cleanup
never removes a lock whose ownership has changed.

The orchestration contract is:

1. Call `discover(discoveryPage)` and wait for its successful return. Each item
   contains only an immutable identity and optional source key, source timestamp,
   and normalized SHA-256 content hash. No processing can start for an undiscovered
   identity. Exact duplicate discovery is idempotent; conflicting duplicates in
   one page fail atomically. Each descriptor is a complete observation: omitting
   optional fields clears that current-source metadata rather than inventing a
   known key/timestamp. Historical success remains until another export succeeds.
   Older timestamped rediscovery does not regress newer durable metadata.
2. Call `beginAttempt(identity)` before source processing. `fail(identity,
   { code, retryable, nextRetryAt? })` retains failed work and the last successful
   export. Failure codes come from a fixed small vocabulary, never a raw exception.
3. Pass the store as the `RecoverableOutputWriter` lease. After preflight/staging
   and before file replacements, the writer calls `prepareExport(records)`.
   This durably marks the batch unfinished and rejects stale/undiscovered metadata.
   It is safe to repeat for the same in-progress batch during journal recovery.
4. After every generated file and the output manifest are committed, the writer
   returns an opaque `DurableExportReceipt`. Call `store.commitExport(receipt)`.
   The receipt is authenticated in-process and checked against the current
   manifest and every managed output file. A fabricated, stale, edited-output, or
   pending-journal receipt cannot advance state. Every record in the batch advances
   together in one checkpoint replacement. There is no unrestricted `markSuccess`.

A receipt lost after output completes but before state commits is harmless:
restart, rerun the writer with the same discovered record metadata and bundle,
then commit its newly verified receipt. When an unfinished journal exists, recover
that journal before starting another output transaction. If restored metadata no
longer matches its records, preserve both and rediscover/reconcile explicitly;
never discard the journal or pretend the old checkpoint is current.

## Record identity and checkpoint

Identity is the existing tuple `(connector, instance, immutableId)`, encoded with
`sourceIdentityKey`. Display/source keys are descriptive metadata, never primary
keys. Two source instances with the same ticket key do not collide. Records keep:

- `pending`, `current`, `changed`, or `failed` status;
- separate `ready`/`in-progress` processing state;
- discovery time and latest discovered source key/timestamp/hash;
- last successful export time, source timestamp when known, normalized hash,
  configuration-root-relative output path, and transaction ID;
- total attempts, last-attempt time, and bounded retry metadata.

`current` means this durable discovery has a verified successful export checkpoint.
It is not an assertion that an external source has stopped changing, or that no
human has edited an exported file since the checkpoint. Output verification checks
those edits before any subsequent write. A changed record or failed attempt never
erases historical success. An output-location change invalidates current status
while preserving that history. `unfinished()` reconstructs every noncurrent record.

When a process restarts after an in-progress attempt, that item becomes `failed`
with the retryable `interrupted` code. The attempt count is retained. Already
successful siblings remain current on ordinary restart. `snapshot()` returns a
copy; mutating it cannot mutate live or persisted state. A persistence failure
poisons the current lease: reopen it rather than continuing after an uncertain
write outcome.

## Files, versions, migration, and corruption

The active file is `.contextory/state/checkpoint.json`, with `schemaVersion: 1`,
a monotonic revision, and a validated record list. Every replacement first saves
the previous valid checkpoint as `checkpoint.last-good.json`. State and backup
writes use an exclusive private temporary file, a complete write, file `fsync`,
atomic rename, and parent-directory flush. Snapshots are bounded to 64 MiB. Every
existing path component must be a real directory or regular single-link file;
symlink/hard-link redirection is rejected. Created runtime files use mode `0600`.

Version 1 is the first product schema. The supported version-0 migration fixture
is the same metadata-only record shape with top-level `entries` instead of
`records`, plus `schemaVersion: 0` and `revision`. It exists to exercise the
migration contract, not to claim a previously released schema. Migration saves
exact original bytes to `checkpoint.v0-<random>.json`, validates the transformed
v1 state, then durably replaces the active file. Invalid migrations preserve the
original. Newer schemas are refused without downgrading or overwriting backups.

Invalid JSON or malformed supported state is copied to a private
`checkpoint.corrupt-<random>.json`, then normal opening fails. There is no automatic
empty reset. Explicit `recovery: 'last-good'` validates and restores the last-good
backup. If the backup is missing or invalid, recovery stops. If the checkpoint is
missing while a backup exists, ordinary opening likewise refuses to create empty
state. Recovery preserves all historical successful metadata in that backup, but
marks recovered current records changed because the output journal or latest
source discovery may be newer. Reverify those records before treating them as
current. The backup may lag by one checkpoint, so rediscover source work rather
than treating recovery as proof of complete source coverage. Human notes are never
read, written, or reset by this store.

Corruption backups preserve original bytes for recovery, including unexpected
content from an externally corrupted file; treat these backups as private and do
not attach them to diagnostics. Diagnostics expose fixed codes/messages, never
JSON parser excerpts, input values, source payloads, or raw filesystem exceptions.
Orphan temporary files are not considered checkpoints and may be inspected during
explicit offline maintenance; normal operation never promotes them.

## Crashes and platform limits

After a process crash the locks intentionally remain. Stop other invocations and
call `recoverAbandonedRunLocks({ root, config })` explicitly. It removes only locks
whose recorded owner is on this host and provably no longer exists. Live owners,
permission-denied probes, remote-host locks, malformed metadata, and PID reuse
fail closed. Do not run competing recovery operations. If the owner cannot be
verified, inspect the files manually rather than requesting a forced lock steal.

On Linux/macOS, file and directory flush errors stop the run. On Windows, file
`fsync` and atomic replacement remain mandatory, but Node does not portably expose
directory flushing. Only Windows directory-flush unsupported/access errors are
handled as that documented limitation. Process-crash recovery is supported;
power-loss durability on Windows depends on the filesystem and is not guaranteed
by this library. Unrelated filesystem errors and all file-flush failures still
stop the run. Network filesystems and manual concurrent filesystem edits are not
claimed to have transactional guarantees.

Tests exercise real process exits at discovery/attempt/failure/success, unfinished
reconstruction with successful siblings, same-output overlapping invocations,
forged/stale receipts, edited output, duplicate discovery, corruption recovery,
schema migration, linked-path refusal, and disk-full-style failure injection at
all checkpoint/backup write/flush/rename boundaries. Output transaction recovery
and preserved human-file conflicts have additional coverage in the output writer
suite. Multi-file generated output uses a recoverable journal, not an atomic
snapshot for concurrent readers; successful checkpoints advance only after its
whole transaction is complete.
