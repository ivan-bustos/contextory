# Turn downloaded JSON into OKF

The `/contextory` skill reads the verified local download queue and writes
connected OKF 0.2 files. It does not connect to the source or load a connector.
GitHub and Jira use the same conversion path. Keep the workspace's
`contextory.config.json`, download directory, and matching private
`.contextory/` checkpoint together. Do not edit or copy loose JSON into the queue.

## Run in Claude Code

Use a checkout of Contextory that includes this skill. With Node.js 24 or later,
build the helper once in that checkout:

```bash
npm ci --ignore-scripts
npm run build
```

Then open the workspace where you already downloaded the JSON. For example,
if the workspace and Contextory checkout are sibling folders:

```bash
mkdir -p .claude/skills
cp -R ../contextory/skills/contextory .claude/skills/
env -u CONTEXTORY_GITHUB_TOKEN -u CONTEXTORY_JIRA_API_TOKEN -u CONTEXTORY_JIRA_EMAIL claude
```

Inside Claude Code, type:

```text
/contextory 3 items per iteration, 1 iteration. Use ../contextory as the built runtime.
```

The skill resolves the checkout to an absolute path for the helper. This first
run processes up to three downloaded items. No new import or reinstallation is
needed to convert. Do not let the downloader run at the same time.

## What to expect

Invoke `/contextory`. It asks for:
- Items per iteration.
- Number of iterations.

Both are positive integers up to 10000, with no silent defaults. A ticket and its
comments count as one item. The loop stops early if empty or blocked.

For a new conversion, the helper puts the bundle in the `okf` subdirectory of
the configured `downloadDirectory`. With `"downloadDirectory": "knowledge"`,
open `knowledge/okf/generated/index.md` and keep human work in
`knowledge/okf/notes`. Pending JSON stays directly in `knowledge/`.
Existing conversions keep their recorded destination when resumed, including
`contextory-okf/` for older runs. Do not move an existing bundle or change
`downloadDirectory` to switch destinations.

Existing concepts and indexes are refreshed to connect relationships as new
batches arrive. No source relationship is guessed.

The helper validates written OKF and links, records converted status durably, and
then removes the exact downloaded JSON from the queue. An exact source copy remains
under private `.contextory` state for crash recovery and later relinking. Unchanged
source stays converted in CLI counts; updated source becomes pending again. Do not
delete checkpoints or recovery copies. Download writes and conversion cannot
overlap. State is rechecked between batches.
Hand-edited generated files are preserved and block replacement; keep notes separate.

## Run without Claude Code

From the workspace, call the same local helper directly:

```sh
node /path/to/contextory/skills/contextory/scripts/run.mjs --runtime /path/to/contextory --items-per-iteration 10 --iterations 3
```

These values are examples. The helper prints per-iteration progress to stderr and
a final JSON count to stdout. Exit codes: 0 queue empty, 3 limit/interruption with
work remaining, 2 blocked. Retry the same request after resolving a blocker; never
manually mark or delete inputs. The helper makes no network calls and needs no source
credentials. Your harness's model/data policy still applies when it reads content.
