# Contextory

Contextory is a CLI tool that downloads Jira content into local JSON files.

This is the simplified product contract. The current build still needs the changes
listed in [Current build](docs/simple-workflow.md), including a `stop` command.
This documentation update does not change the implementation.

## Three commands

Run Contextory from the project you want to download Jira content into:

- `contextory start`: start a download, or check for updates after it finishes.
- `contextory resume`: continue an interrupted or incomplete download.
- `contextory stop`: stop safely, keeping downloaded files and progress for resume.
  **Not implemented yet.**

The intended workflow needs no separate initialization command. Contextory's job
ends at JSON files. AI conversion, OKF generation and local search are outside
this CLI's scope.

## One configuration file

All configuration must come from `contextory.config.json` in the project where
Contextory is run. No setup wizard, alternate config path or configuration flags
are part of the intended interface.

The existing build accepts these non-secret Jira settings:

```json
{
  "schemaVersion": 2,
  "provider": {
    "name": "jira-cloud",
    "instance": "your-jira-cloud-id",
    "siteUrl": "https://your-team.atlassian.net",
    "scope": { "kind": "project", "value": "DEMO" }
  }
}
```

Use the actual Atlassian cloud ID for `instance`. To select tickets with JQL,
replace `scope` with `{ "kind": "jql", "value": "project = DEMO" }`.
Optional `provider.acceptanceCriteriaField` selects an exact Jira field ID, such
as `customfield_12345`, to retain as acceptance criteria.
Optional `limits` sets `pageSize`, `maxTickets` and `maxDurationSeconds`.

**File-only configuration is not complete:** the current build still reads Jira
credentials from environment variables and rejects inline credentials. The
credential schema and secure handling need implementation before this file can
be the only configuration source. Do not put tokens in this example or commit
credentials to Git.

## JSON files

Today, downloads are saved under `.contextory/download/inbox/` in the project.
Each file contains a ticket's identity, revision and normalized Jira content:
title, description, status, timestamps, comments, relationships, attachment links
and configured acceptance criteria. Attachment binaries and unmapped custom
fields are not downloaded. This is not a raw Jira backup.

Only content visible to the Jira account and selected by the project or JQL is
included. Known sensitive patterns are filtered, but private information can
remain in ticket text. Review files before sharing them. Keep `.contextory/`
private and do not edit or remove its files while a download is running.

## Working on Contextory

[Current build and remaining changes](docs/simple-workflow.md) ·
[Development and checks](docs/development.md)
