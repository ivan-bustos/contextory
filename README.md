# Contextory

Portable, source-linked requirements knowledge. Jira Cloud is the first adapter under development. [Roadmap](https://github.com/ivan-bustos/contextory/issues/1).

## Status

Current build: validated initialization/configuration, canonical OKF profile,
normalized connector contract, fixture-tested Jira discovery, detail/comment
retrieval and rich-text normalization, plus reusable OAuth 2.0 (3LO) components
and source-bound authenticated transport tested with simulated credentials.
**Not yet a usable live Jira exporter.** OAuth is owner-approved; real app
registration and deployment setup remain pending. The CLI has no login or live
Jira connection. Confidential app secrets must stay in a trusted service, never
in the distributed CLI. Typed source relationships, recoverable JSON state, protected output writes and
validated normalized-snapshot export are implemented as reusable APIs. Bounded
sync CLI orchestration, incremental retrieval and reconciliation remain separate
tickets. See the [snapshot export contract](docs/snapshot-export.md).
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
[Initialization/configuration](docs/configuration.md) ·
[Jira retrieval](docs/jira-retrieval.md) ·
[Jira normalization](docs/jira-normalization.md) ·
[Accepted OAuth choice and setup boundary](docs/decisions/0002-jira-authentication-proposal.md) ·
[OAuth components and setup](docs/jira-oauth.md) ·
[Relationships](docs/relationships.md) ·
[Durable sync state](docs/sync-state.md) ·
[Output recovery](docs/output-recovery.md) ·
[Normalized snapshot export](docs/snapshot-export.md)

## Safety boundaries

Runtime state under `.contextory/` and credentials stay out of Git and packages.
Knowledge output is configurable and explicit. Initialization separates generated
content and human notes beneath the chosen output folder.
Attachments are links and metadata only. Contextory never automatically commits
or pushes a knowledge repository, downloads attachments, or sends source content
to an AI vendor. Developers control Git and any later publication.
