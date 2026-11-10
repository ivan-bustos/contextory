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

To run directly from source:

```sh
npm run build
node dist/cli/main.js --help
```

From a different project, use the absolute path to that built entry point.
Pulling source does not rebuild `dist`. Packaging is optional: run `npm run build`
then `npm pack --ignore-scripts`, and reinstall the resulting archive if using an
installed CLI. The package is private and unpublished.

## Code

- `src/cli/main.ts`: the three commands, output and process signals.
- `src/download/`: config, durable downloads, timestamps, conversion status and sanitization.
- `schemas/`: bundled configuration/download contracts and synthetic examples.
- `src/schema/validation.ts`: offline runtime schema enforcement.
- `src/connectors/jira/`: authentication, reads and incremental discovery.
- `tests/cli-download.test.ts`, `tests/download-*.test.ts`: download regressions.

Keep the public interface limited to `validate-config`, `start` and `resume`.
Retain source and filesystem safety checks when simplifying internals. Configuration
examples, help, tests and downloaded-file metadata must agree. Do not modify
synthetic Markdown fixtures merely because they look like documentation.
