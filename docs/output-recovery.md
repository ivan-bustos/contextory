# Recoverable generated output

Implements issue #12 alongside the durable state store (#11). The library API is
local-only: it neither retrieves a source nor runs Git, publishes, or calls AI.
The selected configuration determines the roots. All knowledge files are beneath
`output.generated`; handwritten material stays in the separate `output.notes`.
Private journals, staging bytes and hash manifests live in the Git-ignored
`.contextory/state/output/` directory beside the configuration. They are not part
of a portable OKF bundle and must not be committed.

## API and durable boundary

Open `RunStateStore` and retain its lifetime lease. Persist source discovery first.
Construct `RecoverableOutputWriter({root, config, lease: store})`, then use:

- `recover()` before starting another source snapshot. It returns `undefined` if
  there is no pending transaction, or the recovered result.
- `write(bundle, {records, exportedAt})` for a safe-path-to-text bundle. Each record
  has the immutable source identity, normalized source content hash, optional
  source key/update timestamp and a configuration-root-relative `outputPath`
  including `output.generated`.
- A `written` or `unchanged` result contains an opaque, immutable `receipt`.
  Pass it to `store.commitExport(receipt)` to atomically checkpoint every record.
  Always close the store in `finally`.
- A `conflict` result lists generated-relative filenames and has no receipt.
  Preserve the files and ask for a human resolution; there is no force-overwrite.

Discovery/revision mismatches are rejected before a recovery journal is created.
The writer durably prepares records as in-progress before any generated content
changes. It prepares again idempotently during recovery. A receipt is created only
after every managed file and the ownership manifest are durable and the pending
journal is removed. The state store checks receipt provenance, configuration and
all current managed file hashes before recording success. Copies or JSON versions
of receipts are not valid, and editing output invalidates outstanding receipts.

An identical rerun does not rewrite files or duplicate concepts. The source hash
is the normalized source revision/content hash, distinct from each generated
file's SHA-256 and the sorted complete manifest hash. The source adapter/exporter
is responsible for supplying matching normalized content; a receipt authenticates
durable output, not the truth of an upstream source assertion.

## Staging and restart

1. Validate all bundle paths, content, records, existing ownership and local edits.
2. Durably mark the participating records in-progress through the store lease.
3. Exclusively stage complete new files and fsync their bytes and directories.
4. Atomically persist a versioned journal containing expected old/new file hashes,
   staging names, the new manifest and the source records to checkpoint.
5. Revalidate all targets and staging bytes. Replace each target with a complete
   staged file using atomic rename, then sync affected directories.
6. Verify every managed file and atomically replace the ownership manifest.
7. Remove only the journal and known staging files belonging to this transaction.
8. Return a receipt; the caller atomically commits the state checkpoint.

The bundle is a multi-file transaction, not a single atomic directory swap. During
an interruption, readers can briefly see a mixture of complete old and complete
new files. Each participating source record remains non-current until the whole
bundle is verified. Recovery finishes the recorded transaction before another one
can start, accepting each target only when it matches its recorded old or new
hash. It never infers completion from a file's presence alone.

After a failure, preserve `.contextory/`, resolve disk-full/permission failures,
close/reopen the run and call `recover()` before discovering newer revisions. The
state-store lock recovery procedure applies after process death; the writer never
steals a lock. If a crash happened before journal persistence, or after its removal
but before a checkpoint, rerun the same source export. Existing complete output
can then produce a fresh verified receipt. Staging left before journal persistence
is private, rebuildable data; it does not indicate a completed export. The default
transaction ID is fresh on each attempt. Do not reuse an explicit transaction ID
for different bytes.

Corrupt/newer metadata, missing staged bytes or human changes cause a clear failure
or conflict. They are not silently reset or deleted. Restore the expected managed
bytes from a trusted copy, retaining human edits in notes, before retrying. If the
recorded source revision was superseded outside this workflow, preserve the
journal for deliberate recovery rather than marking its older content current.

## Preservation and scope

- Human notes and decisions are never opened for writing by the writer.
- Existing unowned files are never adopted, even if their contents match.
- A changed or deleted managed file is a conflict, not permission to regenerate.
- Files omitted from a later bundle remain owned and intact. A partial source
  retrieval is not evidence of deletion. Indexes may describe only the supplied
  snapshot while older concepts remain unindexed. Reconciliation/tombstones and
  deletion policy belong to a later issue.
- No automatic cleanup targets unrelated generated files or notes. Only known
  journal/staging entries are removed. A corrupt staging directory is preserved.

## Path, content and platform safety

Paths must be canonical portable relative paths. Traversal, absolute paths,
encoded separators, control characters, device names, Git/runtime components,
file/directory conflicts, case-fold collisions and Unicode compatibility collisions
fail before writing. Unicode names must use NFC. Existing symlinks in any ancestor
and hard-linked files are rejected, including manifests and staging. The output
and notes roots must remain distinct after Unicode/case normalization.

Content checks reject clear private-key/token/authorization payloads and unsafe
active Markdown/image/HTML or provenance links: local file/drive/UNC links,
traversal beyond the bundle, dangerous schemes, URL userinfo and credential query
or fragment parameters. Relative navigation is resolved against the document's
bundle path. Errors never quote source text or raw filesystem errors. Ordinary
source prose, Unicode and code examples of local paths remain byte-for-byte
intact. This is a conservative guard, not a guarantee that all confidential source
material or arbitrary secrets can be identified. Choose an authorized source
scope and review source exports; the writer never silently redacts evidence.

Files require fsync before rename. Directories are fsynced where supported. Windows
may reject directory open/fsync with documented unsupported-operation or directory
access codes; only those Windows directory cases are skipped. Process-crash
recovery remains supported, but power-loss durability on such platforms depends
on filesystem guarantees. Runtime staging and generated output must be on the
same filesystem for atomic rename; a cross-device failure stops safely with the
journal preserved. Network filesystems with weak rename/fsync semantics are not
assumed safe. There is no claim of protection against a malicious local process
concurrently swapping path ancestry; the state lease serializes cooperating runs.

## Verification

`tests/output.test.ts` covers all named before/after stage, journal, preparation,
file replacement, manifest and cleanup boundaries; ENOSPC/access fault injection;
real filesystem permission denial where supported; restart with the real state
store; unchanged reruns and retained omitted files; managed edits and notes;
corrupt metadata/staging; forged/stale receipts; path aliases/traversal/symlinks/
hardlinks; credential and unsafe-link payloads; and preservation of ordinary
imported text. State checkpoint fault cases are also covered by the state suite.
