# Contextory

Download GitHub issues to local JSON, then optionally turn that JSON into Open
Knowledge Format (OKF) files. Contextory handles the local workspace and
checkpoints. The GitHub connector makes the read-only requests to GitHub.

## GitHub beta: start here

You need Node.js 24 or newer, both matching beta tarballs, and a GitHub
fine-grained personal access token for the repository you want to import.
Give the token **Issues: Read**; GitHub includes read access to repository
metadata. Use a new workspace and install exactly one connector per workspace.

**1. Install both files.** Run this in a workspace containing both tarballs.

```sh
npm install --save-exact --ignore-scripts ./contextory-1.0.0-beta.1.tgz ./contextory-github-1.0.0-beta.1.tgz
```

Install these private beta packages from the paired tarballs, not by name.
Installing may need registry access for public dependencies. Maintainers can also
[build both files from source](docs/connector-packages.md#build-a-pair-of-tarballs).

**2. Create `contextory.config.json`.** Replace `owner/repository` with your
repository. Keep the same `instance` and download path when resuming.

```json
{
  "schemaVersion": 2,
  "provider": {
    "name": "github",
    "instance": "my-stories",
    "scope": { "kind": "repository", "value": "owner/repository" }
  },
  "downloadDirectory": "knowledge"
}
```

Set `CONTEXTORY_GITHUB_TOKEN` in the environment of your terminal, ideally via a
password manager. In Bash, you can enter it without echoing it or recording it in
shell history:

```bash
read -rsp 'GitHub token: ' CONTEXTORY_GITHUB_TOKEN; printf '\n'
export CONTEXTORY_GITHUB_TOKEN
```

Do not put the token in the JSON, command arguments, or Git. Contextory does not
load `.env` files.

**3. Import issues.**

```sh
npm exec --offline -- contextory validate-config
npm exec --offline -- contextory start
```

Validation only checks the local setup. `start` contacts GitHub and saves
normalized JSON under `knowledge/`. The npm `--offline` flag just ensures npm
uses the installed CLI. For interrupted imports, run
`npm exec --offline -- contextory resume --verbose`. Run `start` again to check
for changes; unchanged files are not rewritten. Keep both `knowledge/` and
`.contextory/` out of Git if the data is private, and keep them together with the
configuration to resume.

**4. (Optional) Convert to OKF.** Use the
[offline converter or Claude Code skill](docs/conversion-skill.md). With the
configuration above, start reading at `knowledge/okf/generated/index.md`.

## More information

- [What gets imported, configured, and redacted](docs/download-reference.md).
  Redaction is pattern-based, not anonymization; review output before sharing it.
- [Package compatibility, upgrading and source builds](docs/connector-packages.md).
  The existing Jira connector is maintained separately and is not paired with
  this GitHub beta. Keep your existing Jira workspace and version pair intact.
- [JSON schemas](docs/json-schemas.md) · [Contributing and tests](docs/development.md).
