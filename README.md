# Contextory

Portable, source-linked requirements knowledge. Jira Cloud is the first planned
real adapter. [Roadmap](https://github.com/ivan-bustos/contextory/issues/1).

## Status

Foundation build: help/version CLI, canonical OKF profile/reference projection,
and normalized connector contract with synthetic fixtures. **Not yet a usable Jira
exporter.** Authentication, real retrieval, state recovery and live export remain
separate roadmap tickets. No package has been published.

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
[Connector contract](docs/connector-contract.md)

## Safety boundaries

Runtime state under `.contextory/` and credentials stay out of Git and packages.
Knowledge output is configurable; the proposed default is `knowledge/contextory/`.
Attachments are links and metadata only. Contextory never automatically commits
or pushes a knowledge repository, downloads attachments, or sends source content
to an AI vendor. Developers control Git and any later publication.
