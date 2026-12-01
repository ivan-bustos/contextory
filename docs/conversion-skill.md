# Turn downloaded JSON into OKF

After a download, run the offline converter from the same workspace. It reads
the local queue and writes OKF 0.2. It does not connect to GitHub or Jira, load
a connector, or need source credentials. Keep the configuration, download
directory, and private `.contextory/` checkpoint together. Do not copy loose
JSON into the queue or run downloads and conversion at the same time.

## Run without Claude Code

With the alpha installed in the workspace:

```sh
node node_modules/contextory/skills/contextory/scripts/run.mjs --items-per-iteration 3 --iterations 1
```

This converts at most three items. The helper prints progress to stderr and
final counts to stdout. An exit code of `0` means the queue is empty, `3` means
more work remains after a limit or interruption, and `2` means blocked. Repeat
the command to continue, or resolve the reported blocker first.

## Run in Claude Code

From Bash in the same workspace:

```bash
mkdir -p .claude/skills
cp -R node_modules/contextory/skills/contextory .claude/skills/
(unset CONTEXTORY_GITHUB_TOKEN CONTEXTORY_JIRA_API_TOKEN CONTEXTORY_JIRA_EMAIL; claude)
```

Enter this in Claude Code:

```text
/contextory 3 items per iteration, 1 iteration. Use ./node_modules/contextory as the installed runtime.
```

For a custom credential environment variable, unset that one in the subshell
as well. If you are using a built checkout instead of the installed package,
copy its `skills/contextory` directory and point the skill at that checkout.
The converter runs locally. The enclosing AI harness has its own data policies;
verify them before giving it access to private files.

## Files and resuming

With `"downloadDirectory": "knowledge"`, open
`knowledge/okf/generated/index.md`. Keep human notes under
`knowledge/okf/notes/`. Existing conversions keep their recorded destination
when resumed, including `contextory-okf/` for older workspaces. Do not move an
active bundle or rename the download directory.

A ticket and its comments count as one item. Both loop limits must be positive
integers up to 10,000. After validating the OKF output, the helper records
conversion status and removes the processed queue JSON. A private recovery
copy remains under `.contextory/`. An updated ticket is eligible again;
unchanged tickets stay converted. Hand-edited generated files are not silently
overwritten and can block conversion; keep notes separate.
