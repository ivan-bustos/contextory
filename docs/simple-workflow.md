# Download, then convert

Contextory has two separate jobs:

1. **The CLI downloads sanitized ticket JSON.** It owns provider authentication,
   initial synchronization and later incremental discovery. It never invokes AI.
2. **Your AI harness converts the local inbox to linked OKF files.** The bundled
   [conversion skill](../skills/contextory-convert/SKILL.md) uses only local files
   and offline inbox commands. It never connects to the provider or loads credentials.

Existing schema-version 1 `sync`/`resume` workflows remain available. They are not
silently migrated or changed by this workflow. No package has been published yet;
use `node dist/cli/main.js` in place of `contextory` in a built checkout.

## Configure the provider once

Save `contextory.config.json` in the repository. A minimal Jira example:

```json
{
  "schemaVersion": 2,
  "provider": {
    "name": "jira-cloud",
    "instance": "your-stable-cloud-id",
    "siteUrl": "https://your-team.atlassian.net",
    "scope": { "kind": "project", "value": "DEMO" }
  },
  "output": "knowledge/contextory"
}
```

Use `scope: {"kind":"jql","value":"your exact JQL"}` for a JQL scope. Supply
`CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` only to the downloader's
environment or password manager, never this file. See
[authentication](jira-authentication.md). All commands are noninteractive.

```sh
contextory init --provider jira-cloud
contextory start
contextory resume
contextory status --json
```

Initialization validates provider authentication and scope access before creating
local state. `start` downloads the configured scope initially and discovers changes
incrementally on later runs. `resume` continues interrupted or bounded work. Keep
running start/resume until coverage is complete; neither command invokes AI.
Changing the provider/scope configuration is not silently accepted as the same
checkpoint. Optional `limits` keys are `pageSize` (default 50), `maxTickets`
(default 10000000), and `maxDurationSeconds` (default 604800). Conversion batch
size is separate and does not change provider paging.

Stop with Ctrl-C (SIGINT) or SIGTERM and run `resume` later. A first `resume`
after initialization also starts the initial download; once a scan completes,
`resume` does nothing and `start` checks for new changes. Progress goes to stderr;
`--json` keeps the final stdout result machine-readable. Exit 0 means the download
scan completed, 3 means work remains or was paused, and 2 is setup/safety failure.
A completed download does not mean the inbox has been converted yet. After a hard
process crash, `start --recover-locks` or `resume --recover-locks` can remove only a
verified abandoned same-host lock; running or uncertain owners are never displaced.

## Coverage and incremental consistency

- All issue types in the configured scope are included: stories, tasks, bugs,
  epics, subtasks and custom types. Contextory adds no issue-type filter. Use a JQL
  scope such as `created IS NOT EMPTY` to include all tickets visible to the account
  across projects, or select a narrower project/query deliberately.
- The initial adapter retains normalized title, description, configured acceptance
  criteria, status, timestamps, comments, relationships, and attachment links and
  metadata. Binary attachments and arbitrary unmapped custom fields are not
  downloaded. This is normalized ticket JSON, not a raw dump of every Jira field.
- Incremental Jira discovery uses an overlap window. Because Jira does not promise
  that every comment/link change advances the parent issue timestamp, the adapter
  also does a full verification read at least daily when you invoke `start`.
  Unchanged retained content does not create a new inbox revision; source updates,
  comment edits/removals and relationship changes do. No background job is created.
- A scan watermark advances only after every discovered ticket is safely stored.
  Failed reads and unsafe tickets remain retryable; other tickets can finish. A
  pending scan is resumed rather than discarded by either command. Source deletion
  or loss of permission is not interpreted as permission to remove existing OKF.
- Downloads and conversion acknowledgments share a short state lock. A conversion
  of an older revision cannot delete or acknowledge a newer download. The private
  JSON state has a 64 MiB safety limit; reaching it fails closed without advancing
  the checkpoint. Keep this initial release within that local capacity.

The private inbox is `.contextory/download/inbox/`. Each immutable envelope has a
source identity hash and a meaningful-content revision hash. Observation timestamps
alone do not create new work. The JSON is sanitized before persistence. Sanitization
is a best-effort defense, not a guarantee that source prose contains no personal
information: review the data policy for your chosen harness/model.
Known credential signatures and email addresses are filtered; comment authors and
unallowlisted vendor metadata are removed. Redacted fields carry explicit gaps.
Unrecognized or ambiguous unsafe content is rejected rather than persisted. This
does not detect every personal name, address, or confidential fact in prose.

## Convert in your preferred harness

Give Codex, Claude Code, or another OpenAI-compatible agent the bundled
`skills/contextory-convert/SKILL.md`. Install it in the harness's skills directory
or explicitly ask the harness to read it. For example:

> Use the Contextory conversion skill on this repository. Process five tickets
> per iteration, and continue until the local inbox is empty. Preserve my notes.

The skill defaults to 10 tickets per iteration and accepts a different batch size
and optional total/time limit. Conversion uses the model your harness already has
permission to use; Contextory does not select or call a model and does not need an
AI API key. A cloud model can receive the data through the harness, so offline here
means **no ticket-provider access**, not a promise of local inference.

Output goes under `<output>/generated/`; human notes stay under `<output>/notes/`.
The skill creates stable source-identity concept filenames, navigation and links,
preserves facts and gaps, and marks inference separately. References without a
local target remain explicit unresolved text or source links, not broken links.

## Offline inbox commands

```sh
contextory inbox list --limit 10 --json
contextory inbox acknowledge --receipt conversion-receipt.json --json
```

Listing returns only current pending tickets. A receipt has this shape:

```json
{
  "schemaVersion": 1,
  "items": [{
    "id": "<64-character envelope identity hash>",
    "revision": "<64-character envelope revision hash>",
    "outputs": [{
      "path": "concepts/c-<identity hash>.md",
      "sha256": "<SHA-256 of exact saved UTF-8 bytes>"
    }, {
      "path": "index.md",
      "sha256": "<SHA-256 of exact saved navigation bytes>"
    }]
  }]
}
```

Output paths are relative to `<output>/generated`. Include the source ticket
concept, `index.md`, and all files written for the conversion. Its `x_contextory.identity`
must match the source identity and `x_contextory.download_revision` must match
the receipt revision. The acknowledgment checks file safety, exact hashes,
Contextory profile metadata, source provenance and local link validity before
recording completion. This is a mechanical check, not a semantic quality guarantee.

Only after successful validation and durable receipt/state writes is that inbox
revision removed. Earlier pending downloads of the same ticket that were replaced
by this newest revision are removed at the same time, using a durable revision
ledger. This inbox tracks latest ticket state, not a complete historical archive.
Failed conversion, changed files, broken links, wrong identity, and receipts for
superseded revisions leave downloaded tickets untouched. Retrying the same
receipt is idempotent, including after interruption. If interrupted after completion
state was saved, listing may be empty while the exact JSON still exists: retry the
same receipt to finish deletion. Keep that local receipt until acknowledgment returns.
After a real process crash, add `--recover-locks` to either offline inbox command;
it only removes a lock after verifying its same-host process is no longer alive.
It never loads provider credentials. If another conversion updated shared navigation,
review the saved files and recompute receipt hashes. A replacement receipt is accepted
only while the exact source envelope still exists and every output passes validation. Receipts keep hashes and
output paths, not a second permanent copy of the downloaded ticket body. The
command never deletes provider tickets, generated knowledge or human notes.
Do not delete inbox JSON manually. A newer download requires a new conversion.
