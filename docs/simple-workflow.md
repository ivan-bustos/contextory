# Current build

The [README](../README.md) defines the smaller Jira-to-JSON CLI. This page records
what still differs in the implementation; it is not a second product roadmap.

## Changes still needed

- Add `stop`. The current build stops through Ctrl-C or SIGTERM.
- Let `start` initialize downloads. Today, `init --provider jira-cloud` is required.
- Limit the CLI to `start`, `resume` and `stop`. Extra commands, legacy workflows,
  conversion helpers and their help text are still present in code.
- Finish file-only configuration. The default filename is already
  `contextory.config.json`, but `--config` and other invocation options remain,
  and credentials are resolved from the environment. Inline credentials are
  rejected. Define secure credential handling before changing this.

These are implementation gaps, not features delivered by the documentation change.
No package has been published, and [live Jira acceptance](https://github.com/ivan-bustos/contextory/issues/17)
remains unverified.

## Run the existing build

1. Build the checkout using [Development](development.md).
2. Put the README's schema-version 2 configuration in your project's working
   directory. The CLI reads that directory; it does not search parent directories.
3. Supply `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` through your
   password manager or protected process environment. Use an Atlassian scoped Jira
   API token with read access to the selected scope. See the official
   [token setup](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
   and [Jira REST endpoint requirements](https://developer.atlassian.com/cloud/jira/platform/rest/v3/).
   Contextory does not load `.env` files or save these credentials.
4. From that project, run the commands below. Replace `/path/to/contextory` with
   the absolute path to the built checkout.

```sh
node /path/to/contextory/dist/cli/main.js init --provider jira-cloud
node /path/to/contextory/dist/cli/main.js start
# Stop the running process with Ctrl-C; then continue with:
node /path/to/contextory/dist/cli/main.js resume
```

Initialization checks authentication and scope access. Credentials go directly
to Atlassian's gateway after validating the configured cloud ID and site.
Never put credential values in command arguments, logs or shared files.

## Download behavior

- `start` and `resume` both continue unfinished work. After a completed scan,
  `resume` does nothing; `start` checks for changes. A first `resume` after
  initialization also starts the initial scan.
- All issue types in the selected scope are eligible. Incremental reads use a
  five-minute overlap; a full verification read is due after 24 hours and runs
  when invoked. There is no background service.
- Limits default to `pageSize: 50`, `maxTickets: 10000000` and
  `maxDurationSeconds: 604800`. Reaching a limit pauses work for the next resume.
- Progress is written to stderr and the final result to stdout. Exit codes are
  `0` for complete, `3` for paused/incomplete, and `2` for setup/safety failure.
  Failed tickets remain retryable; progress is saved before advancing a checkpoint.
- JSON files are named `<identity-hash>-<revision-hash>.json` and contain
  `{ "schemaVersion": 1, "id": "...", "revision": "...", "ticket": { } }`.
  Multiple revisions can exist. State tracks the latest; the inbox is not a
  complete historical archive. Do not delete files manually to mark work done.
- The optional `output` setting controls the old conversion layout, **not** the
  JSON download directory. It defaults to `knowledge/contextory`.
- Changing the source, scope, acceptance-criteria field or output invalidates the
  existing state binding. There is no automatic migration or reset. Preserve
  files and resolve the mismatch rather than deleting checkpoints.
- After a hard crash, `start --recover-locks` or `resume --recover-locks` can remove
  only a verified abandoned same-host lock. Never remove a live or uncertain lock.
  Private state files have a 64 MiB safety limit.

The old [conversion skill](../skills/contextory-convert/SKILL.md) remains only for
existing users. It is optional and outside the simplified CLI contract. Its
acknowledgment step can remove converted JSON revisions; do not run it if you
want to retain those files. Download completion does not require conversion.
