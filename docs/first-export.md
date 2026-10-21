# First export and release verification

This is a reproducible **local preview**, not a published package or verified
production release. The fixture CLI runs without Jira, AI, credentials or a
network. The Jira CLI uses locally supplied email + scoped API tokens with no
Contextory server. Real-account acceptance and a live Jira export/resume test
remain release gates. Do not paste credentials into config or CLI arguments.

## Requirements and installation

Use Node.js 24 LTS and npm. The deterministic suite runs on Linux, macOS and
Windows. From a clean checkout:

```sh
npm ci --ignore-scripts
npm run check
npm pack --ignore-scripts
```

`npm run check` performs lint, strict TypeScript checks, deterministic tests and a
local package smoke test. `npm pack` creates a local tarball only. The private
package is not published to a registry. Choose a new empty working directory for
the commands below; replace `/absolute/path/contextory-0.0.0.tgz` with the actual
local tarball path (on Windows, use its absolute Windows path).

```sh
npm exec --yes --ignore-scripts --package /absolute/path/contextory-0.0.0.tgz -- contextory init --connector storyboard-fixture --output knowledge/contextory --batch-size 1
npm exec --yes --ignore-scripts --package /absolute/path/contextory-0.0.0.tgz -- contextory sync --json
npm exec --yes --ignore-scripts --package /absolute/path/contextory-0.0.0.tgz -- contextory status --json
npm exec --yes --ignore-scripts --package /absolute/path/contextory-0.0.0.tgz -- contextory resume --repetitions 10 --json
```

The first sync deliberately does one small batch, so an incomplete exit is
expected until the queue is drained. These commands are noninteractive. Use the
same packed executable for subsequent commands. For local development, replace
its npm-exec prefix with `node /absolute/path/to/contextory/dist/cli/main.js`.

## Output destinations and human notes

The output path is relative to the directory containing the configuration,
regardless of the caller's current directory. Generated knowledge and human
notes use separate directories:

- `knowledge/contextory/generated/index.md`: portable bundle entry point
- `knowledge/contextory/generated/concepts/`: stable source-linked concepts
- `knowledge/contextory/notes/`: your notes and decisions, never rewritten
- `.contextory/`: private state, locks and rebuildable source cache; excluded
  from Git and the package. The cache can contain confidential source content.

For a code repository, initialize beside its existing source files with
`--output-mode code-repository` (the default). For a standalone knowledge
repository, initialize there with `--output-mode knowledge-repository`. Both use
an explicit relative `--output` path; neither creates, commits or pushes Git.
Copy the generated bundle to another folder to inspect portable relative links.
When sharing it, include the complete bundle and review source confidentiality.

Write decisions in the notes directory. Editing managed generated files is
protected as a conflict; it is not an implicit permission to overwrite your
changes. Preserve any edits before making a deliberate recovery decision.
Historical absent concepts and comments are retained, not silently removed.

## Batches, status and interruption

See [bounded sync](sync.md) for the authoritative command/API contract.

- `sync` starts or continues bounded discovery and export work.
- `resume` continues durable unfinished work, including a paused run.
- `status --json` produces redacted machine-readable status.
- `pause` requests graceful stopping at a safe boundary. Ctrl+C also preserves
  completed checkpoints and remaining work.
- `--batch-size`, `--repetitions`, `--max-tickets` and
  `--max-duration-seconds` are finite stopping limits, not daemon controls.
- Retry attempts and delay are finite, explicit policies. A failing ticket must
  remain visible while unrelated work advances.

For sync/resume, exit 0 means the requested work completed or only safety-blocked
tickets remain. Safety-only skips still report incomplete coverage and a
`safetyBlocked` count; exit zero is not proof of a complete export. Exit 3 means safe but
incomplete (limits, pause, retryable/terminal failures or conflicts). Status/pause
commands return 0 when the command itself succeeds; inspect the status payload
before treating the pack as current. Exit 2 means invalid
configuration, unavailable setup or an unsafe operation. Inspect the structured
reason and remaining counts instead of treating every nonzero exit as lost work.
A durably exported record's `current` status refers to its recorded snapshot;
read coverage and reconciliation diagnostics before treating it as current with
the remote source.

For a verified dead process, `resume --recover-locks` can recover abandoned local
locks. Never manually remove an active or unknown-host lock. Output recovery
finishes a staged transaction before new work; state failures retain previous
successful metadata. Corrupt data is never silently reset. See
[state recovery](sync-state.md) and [output recovery](output-recovery.md).

## Jira setup and scope

Configuration is local and does not authenticate:

```sh
contextory init --connector jira-cloud --instance CLOUD_ID --site-url https://your-site.atlassian.net --project DEMO --output knowledge/contextory --acceptance-criteria-field customfield_10042
contextory config validate
contextory config inspect
```

Choose `--jql 'project = DEMO ORDER BY created DESC'` instead of `--project` when
an explicit JQL scope is needed. Validation preserves the configured scope.
Incremental search safely combines its time window with the scope predicate;
unsupported ambiguous JQL is rejected rather than broadened silently. See
[incremental sync](incremental-sync.md) for overlap and coverage limits.

Set up local credentials as described in [Jira authentication](jira-authentication.md).
Supply `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` through your password
manager or protected process environment, then run sync:

```sh
contextory sync --batch-size 1 --max-tickets 1 --json
contextory resume --repetitions 5 --max-tickets 50 --json
```

No credential-reference setup command is required for new or existing pending
configs, including legacy OAuth or methodless configurations. Old OAuth references
are discarded in memory, never reused as API tokens. Config validation does not
prove access. Custom environment references remain an optional advanced setting
and override the default names without fallback. Do not delete output, notes or runtime state.
Never store email/token values in arguments, configuration, logs, output or Git.

Acceptance criteria use an explicit custom-field ID. Missing, unconfigured,
inaccessible and known-empty fields remain distinguishable. Attachments are
metadata and links only; no attachment download or binary/AI indexing occurs.

## Change detection and reconciliation

Overlapping timestamp discovery handles equal timestamps and replays without
duplicating concepts. Relevant-content hashes avoid timestamp-only rewrites.
Changes to description, mapped acceptance criteria, status, comment content and
relationships have deterministic test paths. A failed discovery page cannot
advance its successful high-water mark past unretained work.

A Jira issue's update timestamp is not a proven complete change feed for comment
edits/deletions or all relationship changes. Periodic bounded complete reads
compensate; live timing/permission behavior has not been tested for an owner's
Jira site. See [incremental detection](incremental-sync.md) and
[conservative reconciliation](reconciliation.md).

A missing ticket can be deleted, permission-restricted or outside a changed
scope. Only a complete authoritative scan may produce missing candidates.
Partial scans never imply bulk deletion. Existing concepts and notes remain
until a separate deliberate cleanup decision; restored access uses the same
immutable identity and path.

## Troubleshooting

- Live sync/resume activity is printed to stderr, including with `--json`, while
  stdout retains the final status object. Slow asynchronous phases report every
  five seconds. Ticket keys may appear in progress/warnings; no source bodies or
  credentials are printed. Treat these logs as potentially confidential.
- `Warning [safety-blocked]`: candidate content failed export safety. The ticket
  and all its comments are skipped, previous output is preserved, and other
  tickets continue. Review the ticket locally, without bypassing safety. An
  unchanged blocked ticket is not automatically retried; after fixing content,
  use `--retry-failed` or let discovery observe a newer revision. Inspect the
  incomplete status and `safetyBlocked` count even when safety-only skips exit zero.
- Exit 2 with `Output error [CODE]`: the code and guidance are fixed diagnostics;
  source text, paths and raw exception details are not displayed. For
  `unsafe-content`, a fixed reason distinguishes `invalid-text`,
  `credential-shaped-text`, and `unsafe-link`. A field is reported as `description`,
  `acceptance-criteria`, or `comment` only when an exporter-owned source boundary
  contains the failure; otherwise it is `generated-document`. These are categories,
  not matched text, URLs, or paths. Known validated ticket keys may be displayed
  in per-ticket diagnostics; shared bundle errors do not imply a particular ticket. Review source content locally
  without bypassing export safety. Credential-shaped examples and unsafe URLs in
  code can still be rejected; a match is not proof that a value is a real credential.
  For storage or recovery errors, preserve output and private recovery files.
  Do not reset the workspace or retry repeatedly before addressing the cause.
  Unknown errors retain the generic safe message. Storage recovery behavior is
  unchanged. Ordinary Jira URL prose is checked using Markdown text semantics;
  literal backslashes, credentials, unsafe links and binary nulls remain blocked.
  Smart links and whole HTTP(S) URL labels are checked as complete decoded URLs,
  including credential-bearing suffixes after punctuation. Formatting boundaries
  never permit decoding adjacent code, destinations, or frontmatter. Mixed labels
  and reference identifiers remain conservatively checked as raw source.
  Rejected new source content is checked before caching, so the successful cache
  may not contain the offending revision. Do not share private ticket content or
  expect `status` to identify a rejected field retrospectively.
- Exit 3 with pending work: increase an appropriate finite limit or run `resume`.
- Source failure: inspect its redacted code/retryability. Restore access or wait
  for a bounded retry; successful items remain intact.
- Output conflict: preserve human edits and inspect the managed-file conflict.
  Do not clear the manifest or overwrite notes as a shortcut.
- Locked workspace: finish the active run. Recover only a verified abandoned
  local lock using the explicit recovery option.
- Corrupt checkpoint/cache: preserve private files for diagnosis. A safe failure
  is preferable to silently discarding completed work.
- Jira setup error: check environment injection, token validity, scopes and source
  binding using the authentication guide; a reference alone is not authentication.
- Large scope: narrow source selection and use finite page/item/time bounds.
  JSON state and whole-bundle rendering suit initial local workloads, not an
  unbounded daemon or unlimited enterprise inventory.

## First live-release checklist

- [ ] Review the [Phase 1 acceptance evidence](phase-one-evidence.md).
- [ ] Pass `npm run check` on the exact release candidate on all supported OSes.
- [ ] Verify local scoped-token setup and account policy with separate authorization.
- [ ] Confirm site/cloud binding and permitted reads without exposing credentials.
- [ ] Run the opt-in test-project scenario below and record site/version/times.
- [ ] Resolve or explicitly accept all known coverage and resource limitations.
- [ ] Review generated/config/package content for source secrets and access.
- [ ] Separately approve package identity, licensing/versioning and publication.

### Opt-in Jira test-project scenario (not run by deterministic CI)

Use a separately authorized synthetic Jira project and the locally authenticated
CLI. Record initial issue IDs and exported paths. Export with a one-item
batch, interrupt once during retrieval and once during output, then resume.
Confirm no completed work, links or notes were lost. Rerun unchanged and compare
concept bytes/mtimes. Independently change description, acceptance criteria,
status, comment edit/delete and issue links, including two equal update times.
Exercise incremental discovery and a full compensating read. Temporarily deny
access, move an issue out of scope, restore access and confirm conservative
missing diagnostics plus stable identity. Capture only sanitized results; never
commit credentials or actual private issue content. Do not perform this scenario
against a real project without the separate access/write authorization it needs.

This checklist intentionally remains open until those live setup and evidence
gates are satisfied. A passing fixture/mock preview is not evidence of live Jira
acceptance or a published first release. #17 stays open and #18 remains separate.
