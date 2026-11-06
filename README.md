# Contextory

Portable, source-linked requirements knowledge. Jira Cloud is the first adapter under development. [Roadmap](https://github.com/ivan-bustos/contextory/issues/1).

## Simple workflow

Save the provider configuration and run `contextory init --provider jira-cloud`
once, then run `contextory start` to synchronize sanitized ticket JSON locally. The first run
fetches the configured scope; later runs discover changes incrementally.

Use the bundled [offline conversion skill](skills/contextory-convert/SKILL.md) in
Codex, Claude Code, or another OpenAI-compatible harness to create linked OKF files.
Choose tickets per iteration (default 10). Successfully converted revisions leave
the inbox only after the offline acknowledgment verifies their saved files. The
skill never connects to the ticket provider or loads its credentials.

See the [simple workflow guide](docs/simple-workflow.md). Existing schema-version 1
commands remain supported; this workflow uses a separate version 2 configuration.

## Status

Current build: a bounded, resumable local export preview, with durable queues,
protected writes, incremental Jira change discovery, conservative reconciliation,
and portable source-linked OKF bundles with exact versioned evidence archives.
Deterministic local retrieval searches those archives without Jira or AI. The synthetic fixture CLI runs without
credentials or AI. See the [first-export guide](docs/first-export.md),
[bounded sync commands](docs/sync.md), and [acceptance evidence](docs/phase-one-evidence.md).

The Jira CLI uses local Atlassian email + scoped API-token authentication and
bounded sync/resume directly against Atlassian, with no Contextory server.
Supply `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` at run time through
your environment or password manager, then run sync. No separate credential-reference
setup is needed; custom environment references remain an advanced option.
Credentials are never saved. See [Jira authentication](docs/jira-authentication.md).
**Live-account acceptance remains unverified:** deterministic/mock/package tests
do not replace the real-account acceptance required by
[#17](https://github.com/ivan-bustos/contextory/issues/17).
No package has been published.

## Develop and verify

Use Node.js 24 LTS and npm. CI covers Node 24 on Linux, macOS and Windows.

```sh
npm ci --ignore-scripts
npm run check
node dist/cli/main.js --help
node dist/cli/main.js --version
```

`check` runs whitespace lint, strict type checks, build/tests, an allowlisted
package-content check, and execution of a locally packed artifact via npm exec
(the npx-compatible path). All inputs are synthetic; Jira/AI credentials are not
needed. The packing test uses a temporary directory and deletes it afterward.
Separate commands: `build`, `lint`, `typecheck`, `test`, `pack:check`.

[Accepted foundation](docs/decisions/0001-foundation.md) ·
[CLI and architecture](docs/architecture.md) ·
[OKF profile](docs/okf-profile.md) ·
[Connector contract](docs/connector-contract.md) ·
[Adapter development and conformance](docs/adapter-development.md) ·
[Local retrieval and exact evidence](docs/retrieval.md) ·
[Initialization/configuration](docs/configuration.md) ·
[Jira retrieval](docs/jira-retrieval.md) ·
[Jira normalization](docs/jira-normalization.md) ·
[Authentication decision and history](docs/decisions/0002-jira-authentication-proposal.md) ·
[Local Jira authentication](docs/jira-authentication.md) ·
[Relationships](docs/relationships.md) ·
[Durable sync state](docs/sync-state.md) ·
[Output recovery](docs/output-recovery.md) ·
[Normalized snapshot export](docs/snapshot-export.md) ·
[Incremental detection](docs/incremental-sync.md) ·
[Reconciliation](docs/reconciliation.md) ·
[First-export guide and release checklist](docs/first-export.md)

## Safety boundaries

Runtime state under `.contextory/` and credentials stay out of Git and packages.
Knowledge output is configurable and explicit. Initialization separates generated
content and human notes beneath the chosen output folder.
Attachments are links and metadata only. Contextory never automatically commits
or pushes a knowledge repository, downloads attachments, or sends source content
to an AI vendor. Developers control Git and any later publication.
