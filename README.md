# Contextory

Contextory downloads Jira content as JSON files. It does not run AI or convert
those files into another format.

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
  "downloadDirectory": "jira-downloads"
}
```

`downloadDirectory` is required and must be a safe directory relative to the
project. JSON files are written there, not inside the private checkpoint directory.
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
contextory validate-config
contextory start
contextory resume
```

- `validate-config` checks the configuration and local paths without contacting Jira.
- `start` sets up its own checkpoint on the first run, then downloads tickets.
  Later runs check for updates. An unfinished scan is continued, never discarded.
- `resume` continues interrupted or incomplete work. It does not start a new scan
  after completion. Stop a running download with Ctrl-C.

Add `--json` for a compact final result. Progress goes to stderr. Exit codes are
`0` for complete/valid, `3` for paused/incomplete, and `2` for setup/safety errors.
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
keep their date and conversion status. The separate [`/contextory` skill](docs/conversion-skill.md)
asks for items per iteration and iteration count, then creates connected OKF files
offline. After durable validation it marks the exact revision `converted`, retains
a private recovery copy and removes its queue JSON. CLI pending counts honor that
status; later updates become pending again. Do not mark or delete files by hand.

Tickets include title, description, status, dates, comments, relationships,
attachment links and configured acceptance criteria. Attachment binaries and
unmapped custom fields are not downloaded. Only visible tickets in scope are
included. Known sensitive patterns are filtered, but private information can remain
in prose. Review files before sharing them. This is not a raw Jira backup.

Checkpoints are private under `.contextory/download-v2/`. Keep them for resume.
Existing files from earlier downloads are not imported, removed or reset; the first
run with this format downloads into the configured directory. Corrupt files, unsafe
paths, active locks and changed source/directory bindings fail safely. Do not delete
checkpoints or ticket files to clear an error. A verified abandoned same-host lock
can be recovered automatically after a process crash.

[Conversion skill](docs/conversion-skill.md) · [JSON schemas and examples](docs/json-schemas.md) · [Development and checks](docs/development.md)
