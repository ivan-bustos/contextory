# Install and test separate connectors

Contextory owns the CLI, schema validation, durable checkpoints, credential-pattern
redaction, and normalized JSON. It ships no Jira or GitHub transport. The synthetic
fixture remains built in for offline checks. Use a connector built against
`contextory/connector-sdk` API 1:

| Config provider | Independent repository and npm package |
| --- | --- |
| `jira-cloud` | [contextory-jira](https://github.com/ivan-bustos/contextory-jira) |
| `github` | [contextory-github](https://github.com/ivan-bustos/contextory-github) |

No packages are published. Build from reviewed checkouts on Node.js 24. In the
core checkout run `npm ci --ignore-scripts`, `npm run build`, and
`npm pack --ignore-scripts`. In a connector checkout:

```sh
npm install --ignore-scripts --no-package-lock /absolute/path/to/contextory-0.0.0.tgz
npm test
npm pack --ignore-scripts
```

In a local tooling directory, install core and the chosen connector together
from their local tarballs. These are trusted executable packages, not modules
selected by arbitrary paths or URLs in imported data.

```sh
npm install --ignore-scripts /absolute/path/to/contextory-0.0.0.tgz \
  /absolute/path/to/contextory-jira-0.1.0.tgz
```

Use that installation's Contextory executable in the configuration directory,
for example `/my/tooling/node_modules/.bin/contextory start`. Swap the Jira
tarball for the GitHub tarball, or install both. Each download configuration
still belongs in its own directory. `validate-config` is offline and does not
require either connector to be installed; `start` and unfinished `resume`
give a missing/incompatible connector error before opening a source or writing
new download state.

## Upgrade an existing Jira workspace

Stop active runs. Keep a backup of the configuration, configured download
directory and private `.contextory` directory. Install the matching connector
next to core, and run the new CLI from the same configuration directory. There
is no config, credential, source-ID, envelope or checkpoint migration. Leave
`jira-cloud`, the site, instance, scope, and download directory unchanged. Use
`resume` when the old download is incomplete and `start` for a fresh scan.
Do not delete existing state to resolve an installation error.

## Maintainer tests

`npm run check` exercises core without installing the private connector repos.
The complete regression suite is still available: build core, build both
connectors against its tarball, and install both connector tarballs into the
core checkout's development installation before running
`npm run test:connectors`. For the development checkout only, npm may need
the matching core tarball supplied explicitly to satisfy the private peer:

```sh
npm install --no-save --no-package-lock --ignore-scripts \
  /absolute/path/to/contextory-0.0.0.tgz \
  /absolute/path/to/contextory-jira-0.1.0.tgz \
  /absolute/path/to/contextory-github-0.1.0.tgz
npm run test:connectors
CONTEXTORY_TEST_JIRA_TARBALL=/absolute/path/to/contextory-jira-0.1.0.tgz npm run pack:check
```

For the packed migration check, also set `CONTEXTORY_TEST_PRE_SPLIT_CLI` to the
absolute path of the built pre-split `dist/cli/main.js`. The check starts a
bounded Jira download with that executable, resumes it with the new package,
and asserts the already-downloaded file was not rewritten.

Before updating a connector, verify the full cross-repository integration
against the intended core and connector revisions. There is no cross-repo
credential or automatic install at runtime.
