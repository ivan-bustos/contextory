# Development

Use Node.js 24 LTS and npm in the Contextory checkout:

```sh
npm ci --ignore-scripts
npm run check
```

`check` runs lint, strict type checks, build/tests and a locally packed CLI smoke
test. Tests use synthetic data and mocked Jira; no Jira or AI credentials are
needed. CI runs the same checks on Linux, macOS and Windows. Passing these checks
does not verify access to a real Jira account.

For a build without the full checks:

```sh
npm run build
node dist/cli/main.js --help
```

The package is private and unpublished. Use the built entry point with an absolute
path when running it from another project. The current help still describes the
larger interface; see [Current build](simple-workflow.md) for the gaps.

## Where to look

- `src/cli/main.ts`: command parsing, authentication setup and process signals.
- `src/download/`: configuration, resumable downloads, saved JSON and sanitization.
- `src/connectors/jira/`: Jira authentication, reads and incremental discovery.
- `tests/cli-download.test.ts`, `tests/download-*.test.ts`: download regression tests.

Older export, retrieval and conversion code is still present. Keep documentation
focused on Jira downloads; do not describe the reduced interface as implemented
until the parser, configuration and tests agree.

## Check documentation changes

- Check commands and examples against the current parser and config validator.
- Keep target behavior separate from current-build limitations.
- Verify local links, JSON examples and whitespace, then run `npm run check`.
- Do not modify synthetic Markdown fixtures just because they look like docs.

Superseded architecture, adapter, OKF and phase-one guides are available in Git
history. They are no longer maintained product documentation.
