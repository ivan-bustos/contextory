# Contextory download reference

Start with the [Contextory quickstart](../README.md#quickstart).
Run the CLI from the workspace containing `contextory.config.json`.

## GitHub settings and coverage

Set `CONTEXTORY_GITHUB_TOKEN` in your shell using a fine-grained token scoped to
one repository with **Issues: Read**. Do not put the token in the config file. With a custom
`provider.credentialReference: "env:NAME"`, set `NAME_TOKEN`; it does not fall back to the
default. See GitHub's [repository issues API](https://docs.github.com/en/rest/issues/issues#list-repository-issues).

Open and closed issues and their comments are included;
pull requests are excluded. Issue Markdown is retained subject to Contextory's
existing sensitive-content filter. A Markdown heading named **Acceptance criteria**
or **Criterios de aceptación** also makes that section available separately,
including task-list state. Source URLs point to the original issues and comments.
Cross-issue links remain in the Markdown; attachments, GitHub sub-issues and
Project boards are not fetched.

A fresh start scans the repository again to detect issue and comment changes
without assuming every change updates the parent issue timestamp. It does not
rewrite unchanged JSON or infer deletions from absence. For a repository rename,
start with a separate project config and keep the previous downloads intact.


## Shared configuration options

`downloadDirectory` is required and must be a safe workspace-relative path.
For a fresh workspace use `knowledge` or another name. Keep an existing
workspace's path and configuration together with its download and checkpoint
directories. Use a new workspace to change the source or download path.

All providers support optional `limits`: `pageSize` (default 50),
`maxTickets` (10,000,000), and `maxDurationSeconds` (604,800). A limit pauses
the run; the active ticket read finishes before the time limit is checked again.

## Existing Jira installations

The GitHub beta is not an upgrade for a Jira workspace. For the existing
version pair, use the [Jira connector instructions](https://github.com/ivan-bustos/contextory-jira#configure)
and [compatibility table](connector-packages.md#compatibility-and-upgrades).
Jira-specific options include `provider.acceptanceCriteriaField` (such as
`customfield_12345`) and a project or JQL scope. The default credential
environment variables are `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN`;
`provider.credentialReference: "env:NAME"` instead reads `NAME_EMAIL` and
`NAME_API_TOKEN`. Missing custom values do not fall back.

## Run

From the project containing the configuration:

```sh
npm exec --offline -- contextory validate-config
npm exec --offline -- contextory start
npm exec --offline -- contextory resume
```

- `validate-config` checks the configuration, local paths, and installed connector without contacting the provider.
- `start` starts fresh discovery and keeps unfinished tickets for retry. After a
  successful Jira baseline, it queries for changed issues in bulk, then reads those
  tickets and their comments. Initial runs and periodic Jira reconciliation read
  the full scope. GitHub scans the repository for issue and comment changes.
  Unchanged JSON files are not rewritten or counted as failures.
- `resume` continues the saved scan and retries unfinished tickets. It does not start a new scan
  after completion. Stop a running download with Ctrl-C.

Add `--json` for a compact final result. Progress goes to stderr. Exit codes are
`0` for complete/valid, `3` for paused/incomplete, and `2` for setup/safety errors.
Add `--verbose` to see ticket stages, unchanged results and safe error details:

```sh
npm exec --offline -- contextory start --verbose
npm exec --offline -- contextory resume --verbose --json
```

Failures show an issue key or hashed filename, stage and diagnostic code even
without `--verbose`. Fix the reported cause, then retry with `resume`. No source
bodies, credentials, URLs or raw errors are logged. `pending` counts files awaiting
conversion; `retryPending` counts known tickets still needing download. Those are
different queues. Keep downloaded files and `.contextory/` when retrying.

Jira search is eventually consistent. Incremental queries overlap the last completed
scan by five minutes; a full reconciliation is due after 24 hours, on the next run.
This helps detect changes omitted by search or not reflected in an issue timestamp.
Contextory does not poll while it is idle.

## Downloaded files

Each ticket has one stable `<identity-hash>.json` file containing normalized
source data and download metadata:

```json
{
  "schemaVersion": 2,
  "id": "<identity hash>",
  "revision": "<content hash>",
  "downloadedAt": "2026-11-09T12:00:00.000Z",
  "conversion": { "status": "awaiting-conversion", "reason": "new" },
  "ticket": {}
}
```

The example shows the envelope shape; real files contain the complete retained
ticket. New downloads use reason `new`. If Jira reports an update after the saved
download date, or retained content changes, Contextory downloads it again and sets
`conversion.status` to `awaiting-conversion` with reason `updated`. Unchanged files
keep their date and conversion status. Use the [offline conversion helper](conversion-skill.md) to process the
queue. Do not change conversion status by hand.

Tickets include title, description, status, dates, comments, relationships,
attachment links and configured acceptance criteria. Attachment binaries and
unmapped custom fields are not downloaded. Only visible tickets in scope are
included. Available comment, relationship and attachment-link coverage depends on
the connector; this is not a raw source backup.

### What gets redacted

Before saving a freshly read Jira or GitHub ticket, Contextory removes structured
comment authors and unapproved metadata, and replaces known sensitive values in
retained text with `[redacted]`. It also drops links that contain detected
sensitive values. The local filter uses Redactive for additional credential
formats (including OpenAI, Anthropic, Stripe, AWS temporary access-key IDs and
JWT-shaped tokens) and validates labeled card numbers with Luhn. With
libphonenumber-js, it checks labeled phone numbers (for example, `Teléfono:`,
`WhatsApp:` or `Phone:`); national-format numbers use Colombia as the default.
It also masks common labeled cédula formats. Bare phone-, card- or cédula-like
numbers are not masked by these new rules, to avoid erasing ordinary IDs.
Unsafe structural IDs or detector limits block the ticket rather than writing a
partly checked copy. Both libraries run in-process, with no extra service.

This is not anonymization. Names and addresses in prose, unlabeled numbers,
internal identifiers, and unsupported credential formats may remain. Review the
data before sharing it, including decoded OKF evidence. Upgrading does not erase
or re-sanitize existing downloads, OKF output, or recovery copies. Previously
saved tickets only get the new filter when fetched again; an incremental run is
not a full reimport. If you need a fresh pack under the new rules, use a fresh
workspace and keep old copies private.

Checkpoints are private under `.contextory/download-v2/`. Keep them for resume.
Existing files from earlier downloads are not imported, removed or reset; the first
run with this format downloads into the configured directory. Corrupt files, unsafe
paths, active locks and changed source/directory bindings fail safely. Do not delete
checkpoints or ticket files to clear an error. A verified abandoned same-host lock
can be recovered automatically after a process crash.

[JSON schemas and examples](json-schemas.md) · [Development and checks](development.md)
