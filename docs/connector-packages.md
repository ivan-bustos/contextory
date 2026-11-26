# Install Contextory with one connector

Contextory handles the CLI, validation, checkpoints, and JSON output. It
does not ship a source adapter. Each installation must contain **exactly one**
of the following connector packages and its configuration must match:

| Config provider | Connector |
| --- | --- |
| `jira-cloud` | [contextory-jira](https://github.com/ivan-bustos/contextory-jira) |
| `github` | [contextory-github](https://github.com/ivan-bustos/contextory-github) |

Use Node.js 24 or newer. These packages are currently private and unpublished;
do not try to install them by name from the public registry.

## Install from reviewed tarballs

From the directory containing `contextory.config.json`, install core and one
connector in a single command. For example, for Jira:

```sh
npm install --save-exact --ignore-scripts /path/to/contextory-0.0.0.tgz /path/to/contextory-jira-0.1.0.tgz
npm exec --offline -- contextory validate-config
```

For GitHub, substitute `contextory-github-0.1.0.tgz`. If you need both providers,
use separate installation and configuration directories. To replace a plugin
in the same installation, uninstall the old one before installing the new
one. Keep existing download state with its original provider.

`validate-config` checks the local configuration and installed connector without
authenticating or reaching the source. `start` and `resume` use credentials
provided through the environment. All three commands stop before any download
state writes if the plugin is missing, incompatible, or doesn't match.

## Build a pair of tarballs

If you don't already have tarballs, check out the reviewed versions of
Contextory and your chosen connector. From the Contextory checkout run:

```sh
npm run bundle:connector -- ../contextory-jira
```

Use `../contextory-github` instead for GitHub. The command builds and packs the
core, tests and packs the connector against it, then prints the exact install
command. It uses local checkouts and does not publish anything. Only install
connector packages you trust: they execute in the same process as Contextory.

## Upgrade an existing Jira workspace

Stop active runs and back up the configuration, download directory, and
private `.contextory` directory. Install the matching Jira connector alongside
the new core. Keep the same site, instance, scope, and download directory. Run
`resume` for interrupted work or `start` for a fresh scan. No configuration or
checkpoint conversion is required.

## Maintainer tests

`npm run check` exercises the core package without either private connector.
Provide both connector tarballs (from the bundle command above) to run the
installed-package integration matrix:

```sh
CONTEXTORY_TEST_JIRA_TARBALL=/path/to/contextory-jira-0.1.0.tgz \
CONTEXTORY_TEST_GITHUB_TARBALL=/path/to/contextory-github-0.1.0.tgz npm run pack:check
```

Set `CONTEXTORY_TEST_PRE_SPLIT_CLI` to the built pre-split CLI path to test
resuming an existing Jira checkpoint with the packaged connector. Source-level
adapter regressions can also run with `npm run test:connectors` in a separate
development checkout where both connector packages are available as test dependencies.
