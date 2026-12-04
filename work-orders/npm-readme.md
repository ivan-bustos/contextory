# Contextory npm README

## Scope

Describe the standalone core and its requirement for one compatible connector.
Show a direct npm installation using the default `latest` tag without naming any connector in the README.
Keep connector-specific instructions out of the core quickstart.

```mermaid
flowchart LR
  A[Install core from npm] --> B[Install one compatible connector]
  B --> C[Configure and validate workspace]
  C --> D[Import source material]
  D --> E[Optionally convert local JSON to OKF]
```

## Acceptance

- Core README names no available connector and contains no private tarball install.
- Quickstart links remain valid, and the compatibility guide describes exact peer requirements.
- Documentation-only change: no runtime, package version, repository visibility,
  or registry tag changes.
