# Contextory

Contextory downloads source material to local JSON, tracks progress, and can
convert downloaded material to Open Knowledge Format (OKF).

**Contextory cannot import anything on its own.** It has no built-in source
integration. Every import workspace needs exactly one compatible connector.

## Quickstart

1. **Install Contextory from npm.** Use Node.js 24 or newer. From a new project
   folder, run `npm init -y` first if there is no `package.json`.

   ```sh
   npm install --save-exact contextory
   ```

   This installs the release tagged `latest` and saves its exact version.

2. **Install and configure one connector.** Follow that connector's own
   documentation for its installation command, supported Contextory version,
   and credentials. Create `contextory.config.json` in the project folder
   using the connector's configuration example. Use `knowledge` as the
   `downloadDirectory` for a new workspace. Keep credentials out of the
   config file and version control.

3. **Validate and start the import.**

   ```sh
   npm exec --offline -- contextory validate-config
   npm exec --offline -- contextory start
   ```

   Validation checks local setup without contacting the source. The
   `--offline` flag applies only to npm; the import can still contact the source.
   To recover an interrupted run, use
   `npm exec --offline -- contextory resume --verbose`. Keep the configuration,
   download folder, and `.contextory/` state together. Do not commit private
   downloads or workspace state.

4. **Optional: convert downloads to OKF.** The
   [offline converter and Claude Code skill](docs/conversion-skill.md) work
   with downloaded JSON and do not need a connector or source credentials.
   With `downloadDirectory` set to `knowledge`, open
   `knowledge/okf/generated/index.md` after conversion.

## Reference

- [Connector compatibility and upgrades](docs/connector-packages.md)
- [Import settings and redaction](docs/download-reference.md). Redaction is
  pattern-based, not anonymization. Review the output before sharing it.
- [JSON schemas](docs/json-schemas.md) and [development checks](docs/development.md)
