# Contextory download reference

## Configure

Create `contextory.config.json` in the project where you will run Contextory:

```json
{
  "schemaVersion": 2,
  "provider": {
    "name": "jira-cloud",
    "instance": "your-jira-cloud-id",
    "siteUrl": "https://your-team.atlassian.net",
    "scope": { "kind": "project", "value": "NSA" }
  },
  "downloadDirectory": "knowledge"
}
```

`downloadDirectory` is required and must be a safe directory relative to the
project. Both examples use `knowledge`, but the name is yours to choose. JSON files
are written there, not inside the private checkpoint directory. The selected path
is part of the checkpoint identity. If you already imported to another path, keep
using it, or start a new workspace with the new path. Do not rename an active
workspace’s download directory or edit its private checkpoint.
Keep it out of Git if the tickets are private. `instance` is the actual Atlassian
cloud ID. For a JQL scope, use `{ "kind": "jql", "value": "project = NSA" }`.

Optional settings:
- `provider.acceptanceCriteriaField`: an exact ID such as `customfield_12345`.
- `provider.credentialReference`: `env:NAME` to use `NAME_EMAIL` and `NAME_API_TOKEN`
  instead of the default variables. Missing custom values never fall back.
- `limits`: `pageSize` (default 50), `maxTickets` (10000000), and
  `maxDurationSeconds` (604800). Limits pause work for the next resume; an active
  ticket read finishes before the time limit is checked again.

Supply `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` through your password
manager or protected process environment. Use an Atlassian scoped Jira API token
with read access to your selected scope. Contextory does not load `.env` files or
save credentials. Do not put tokens in JSON, command arguments, logs or Git.
See [Atlassian's token setup](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/).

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
contextory start --verbose
contextory resume --verbose --json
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

The package is unpublished: from a built checkout, replace `contextory` with
`node /absolute/path/to/contextory/dist/cli/main.js`.

## Downloaded files

Each ticket has one stable `<identity-hash>.json` file containing its normalized
Jira data and download metadata:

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
keep their date and conversion status. A separate converter may mark only
`conversion.status` as `converted`; it must preserve the rest of the file and avoid
writing while a download is running.

Tickets include title, description, status, dates, comments, relationships,
attachment links and configured acceptance criteria. Attachment binaries and
unmapped custom fields are not downloaded. Only visible tickets in scope are
included. This is not a raw Jira backup.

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

## GitHub Issues

Use a separate configuration directory per source (including when switching from Jira).
This example reads one repository and writes normalized JSON locally:

```json
{
  "schemaVersion": 2,
  "provider": {
    "name": "github",
    "instance": "github-stories",
    "scope": { "kind": "repository", "value": "owner/repository" }
  },
  "downloadDirectory": "knowledge"
}
```

Supply `CONTEXTORY_GITHUB_TOKEN` from your environment or password manager.
For private repositories, select only the target repository and grant fine-grained
**Issues: Read** (GitHub includes Metadata: Read). With a custom
`credentialReference: "env:NAME"`, set `NAME_TOKEN`; it does not fall back to the
default. See GitHub's [repository issues API](https://docs.github.com/en/rest/issues/issues#list-repository-issues).

Run `contextory validate-config`, then `contextory start`. Use `contextory resume`
for unfinished downloads. Open and closed issues and their comments are included;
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
