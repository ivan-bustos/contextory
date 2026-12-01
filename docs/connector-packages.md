# Install or upgrade Contextory packages

Start with the [GitHub alpha quickstart](../README.md#github-alpha-start-here).
This first alpha pairs `contextory@0.1.0-alpha.1` exactly with
`contextory-github@0.1.0-alpha.1`. Use Node.js 24 or newer; install both private
tarballs in one npm command. The local install may fetch public dependencies.
The alpha does not require building the repositories to import issues.

## Compatibility and upgrades

| Workspace | Core | Connector |
| --- | --- | --- |
| GitHub alpha | `contextory@0.1.0-alpha.1` | `contextory-github@0.1.0-alpha.1` |
| Existing Jira installation | `contextory@0.0.0` | [`contextory-jira@0.1.0`](https://github.com/ivan-bustos/contextory-jira) |

Install one connector per workspace. The existing Jira package requires the
older core; do not upgrade it with the GitHub alpha. Keep separate workspace
folders when using different sources.

Before moving an existing GitHub workspace to the alpha, stop downloads and
conversion, and back up its configuration, download folder, and private
`.contextory/` together. Keep the same repository, instance and download path.
Install both matching alpha tarballs using the quickstart command. Run
`validate-config`, then `resume` for interrupted work or `start` for a fresh
scan. Existing files are not automatically redacted again; see
[redaction and retained copies](download-reference.md#what-gets-redacted).

## Build a pair of tarballs

For maintainers, check out the reviewed alpha commits of
[Contextory](https://github.com/ivan-bustos/contextory) and
[Contextory GitHub](https://github.com/ivan-bustos/contextory-github) into sibling
directories. From the core checkout:

```sh
npm run bundle:connector -- ../contextory-github
```

The command installs build dependencies, builds and packs core, tests and
packs the connector against it, and prints the exact install command. It does
not publish anything. Only install connectors you trust: a connector runs in
the same local process as Contextory.
