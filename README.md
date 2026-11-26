# Contextory

Save Jira tickets or GitHub issues as local JSON files you can read, search, or
process later. Contextory runs the commands, saves the files, and remembers where
a download stopped. The connector talks to Jira or GitHub. Contextory does not
modify your source. The separate offline skill converts downloaded JSON to OKF.

## 1. Choose one connector

| Where is your work? | Install this with Contextory |
| --- | --- |
| Jira Cloud | [contextory-jira](https://github.com/ivan-bustos/contextory-jira) |
| GitHub Issues | [contextory-github](https://github.com/ivan-bustos/contextory-github) |

Install **exactly one** connector per workspace. To use both providers, make
two separate workspace folders and install a different connector in each.

## 2. Install

You need Node.js 24 or newer and two package files (`.tgz`): Contextory itself
and your connector. Both packages are private and unpublished. If you don't
have the files yet, [build them from the two local checkouts](docs/connector-packages.md#build-a-pair-of-tarballs).

In your workspace folder, install the two files in one command. This example
assumes both files are in that folder:

```sh
npm install --save-exact --ignore-scripts ./contextory-0.0.0.tgz ./contextory-jira-0.1.0.tgz
```

For GitHub, use `./contextory-github-0.1.0.tgz` in place of the Jira file.

## 3. Configure and run

Create `contextory.config.json` in the same folder. Copy the example and follow
the credential instructions for [Jira](https://github.com/ivan-bustos/contextory-jira#configure)
or [GitHub](https://github.com/ivan-bustos/contextory-github#configure). Set
`"downloadDirectory": "knowledge"` for a neutral folder name, or choose another
workspace-relative path. Keep your token out of that file and out of Git.

```sh
npm exec --offline -- contextory validate-config
npm exec --offline -- contextory start
```

`validate-config` checks your setup without contacting Jira or GitHub. `start`
does contact the provider and saves JSON in the folder you chose in
`downloadDirectory`. The npm `--offline` flag tells npm to use your local
installation; it does not make the download itself offline.

## Pick up where you left off

If a run stops or some items fail, keep your JSON files and the private
`.contextory/` folder, then run:

```sh
npm exec --offline -- contextory resume --verbose
```

Use `start` again to check for changes. Unchanged JSON files are not rewritten.
Keep the download directory and `.contextory/` out of Git if the content is
private.

- [Turn downloaded JSON into OKF with Claude Code](docs/conversion-skill.md)
- [Install, upgrade, and test the packages](docs/connector-packages.md)
- [Configuration options, output formats, and troubleshooting](docs/download-reference.md)
