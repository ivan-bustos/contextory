# Develop and test Contextory

Use Node.js 24+ and npm in the core checkout:

```sh
npm ci --ignore-scripts
npm run check
```

`check` runs lint, type checks, tests and a packed-core smoke test. CI runs the
core checks on Linux, macOS, and Windows. Tests do not require source or AI
credentials. For local CLI help from a checkout:

```sh
npm run build
node dist/cli/main.js --help
```

## Test the installed GitHub alpha

[Build matching tarballs](connector-packages.md#build-a-pair-of-tarballs), then
run this command from core using the absolute path to the GitHub tarball:

```sh
CONTEXTORY_TEST_GITHUB_TARBALL=/path/to/contextory-github-0.1.0-alpha.1.tgz npm run pack:check
```

The smoke suite installs both tarballs, exercises the actual CLI and converter,
and replays synthetic GitHub responses. It does not verify a real token or
repository permissions. The older, version-matched Jira release line can also
test its connector by setting `CONTEXTORY_TEST_JIRA_TARBALL`.

## Code map

- `src/cli/`: CLI, output and process signals.
- `src/download/`: configuration, checkpoints, local redaction and downloads.
- `src/conversion/`: offline conversion and replay.
- `schemas/`: bundled validation schemas and synthetic examples.
- `tests/` and `scripts/pack-smoke.mjs`: regressions and installed-package checks.

Keep the supported CLI limited to `validate-config`, `start`, and `resume`.
Do not weaken source or filesystem safety checks.
