# Convert downloaded knowledge

The Contextory CLI downloads JSON. The separate `/contextory` skill turns it into
connected OKF files without contacting Jira.

Copy `skills/contextory` into your harness's skills directory. Claude Code uses
`.claude/skills/contextory`; compatible Codex setups use `.agents/skills/contextory`.
Slash command registration depends on the harness. If it does not automatically
register `/contextory`, configure that alias with its skill loader or explicitly
load `SKILL.md`. Keep the complete skill directory and an installed/built Contextory
package available; copied skills pass that package directory as `--runtime`.

Invoke `/contextory`. It asks for:
- Items per iteration.
- Number of iterations.

Both are positive integers up to 10000, with no silent defaults. A ticket and its
comments count as one item. The loop stops early if empty or blocked. The default
output is `contextory-okf/generated/index.md`; keep human work in
`contextory-okf/notes`. Existing concepts and indexes are refreshed to connect
relationships as new batches arrive. No source relationship is guessed.

The helper validates written OKF and links, records converted status durably, and
then removes the exact downloaded JSON from the queue. An exact source copy remains
under private `.contextory` state for crash recovery and later relinking. Unchanged
source stays converted in CLI counts; updated source becomes pending again. Do not
delete checkpoints or recovery copies. Download writes and each conversion batch cannot overlap; state is rechecked
between batches, when interruption requests are handled.
Hand-edited generated files are preserved and block replacement; keep notes separate.

The helper is separate from the CLI's three commands. For an already-built checkout,
the skill runs this from the project containing `contextory.config.json`:

```sh
node /path/to/contextory/skills/contextory/scripts/run.mjs --runtime /path/to/contextory --items-per-iteration 10 --iterations 3
```

These values are examples. The helper prints per-iteration progress to stderr and
a final JSON count to stdout. Exit codes: 0 queue empty, 3 limit/interruption with
work remaining, 2 blocked. Retry the same request after resolving a blocker; never
manually mark or delete inputs. The helper makes no network calls and needs no Jira
credentials. Your harness's model/data policy still applies when it reads content.
