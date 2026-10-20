# Validated initialization and configuration

Implements [issue #6](https://github.com/ivan-bustos/contextory/issues/6) under
[ADR 0001](decisions/0001-foundation.md). This is an offline, noninteractive
configuration and directory initializer. It does not connect to Jira, resolve
credentials, run synchronization, start a background loop, or export source data.
The flags, schema, numerical limits and layout below are conservative, reversible
implementation defaults, not additional owner decisions.

## Initialize explicitly

Choose one registered connector: `jira-cloud` or `storyboard-fixture`. The fixture
is a synthetic offline source; its default instance is `synthetic-team` and scope
is `demo`. It accepts no credential reference, Jira URL, or JQL.

```sh
contextory init --connector storyboard-fixture --use-default-output
```

Jira requires a stable cloud ID, a separate HTTPS site origin, and exactly one
project key or exact JQL expression. These values are configuration only; local
validation cannot prove the cloud ID matches the site, that the project exists,
that JQL is valid on the server, or that the user has export permission.

```sh
contextory init --connector jira-cloud \
  --instance example-cloud-id --site-url https://example.atlassian.net \
  --project DEMO --output knowledge/contextory \
  --acceptance-criteria-field customfield_12345

contextory init --connector jira-cloud \
  --instance example-cloud-id --site-url https://example.atlassian.net \
  --jql 'project = DEMO AND updated >= "2026-01-01" ORDER BY created DESC' \
  --output knowledge/contextory --config contextory.config.json
```

Use one example for a repository, not both with different scopes. A conflicting
rerun fails rather than overwriting an existing configuration.

`--project` takes a project key matching `[A-Za-z][A-Za-z0-9_]*`. `--jql` preserves
the exact supplied text, including whitespace, quotes, ordering and multiline
formatting. No project clause, default ordering, or other filter is appended.
Supplying both is an error. Jira site URLs must be HTTPS `tenant.atlassian.net` origins without userinfo,
paths beyond `/`, queries, fragments, or nondefault ports. The stable instance
must be nonempty and cannot have outer whitespace or control characters. Source
identity and URL are kept separately; no network discovery guesses either.

Acceptance criteria are optional and map an explicit source field ID, never a
display name. Jira accepts `customfield_` followed by digits; the synthetic fixture
accepts its source field IDs, such as `criteria_v1`. Omission means unconfigured,
not empty. Attachments remain links and metadata only.

Every init must provide `--output PATH` or explicitly select the documented
`knowledge/contextory` default with `--use-default-output`. `--output-mode` is
`code-repository` by default or `knowledge-repository` for a standalone knowledge
repository. Mode records intent; neither choice initializes Git or changes remotes.
For a standalone repository, create/select its directory first and point the
config there:

```sh
contextory init --connector storyboard-fixture \
  --config /existing/requirements/contextory.config.json \
  --output knowledge/contextory --output-mode knowledge-repository
```

All relative output paths are resolved beside the selected configuration file,
not beside a later command's current working directory. The config path defaults
to `contextory.config.json` in the current directory. Absolute config paths are
allowed; the config's parent must already exist. There is no parent-directory
search, environment-variable override, auto-detected repository root, or hidden
merging with another config. Use `--config` on every command when it is nondefault.
Values are separate arguments (`--batch-size 50`), not `--flag=value`; duplicate,
unknown, missing, and contradictory flags fail with exit code 2. Help/version
remain read-only and return 0; successful initialization/inspection return 0.

## Layout and existing files

With the default output selection:

```text
repository/
  contextory.config.json
  knowledge/contextory/
    generated/README.md     # reserved for future generated source knowledge
    notes/README.md         # human-owned notes and decisions
  .contextory/
    .gitignore             # contains * to exclude private runtime contents
    state/                 # reserved for local versioned JSON state
```

Generated output, human notes and private runtime data never overlap. Knowledge
paths must be portable, forward-slash-separated, relative directories: no root,
traversal, backslashes, empty components, Windows device names, trailing dots or
spaces, Git metadata or private-runtime components. Overlap checks ignore case
for portability. Config filenames must be portable `.json` filenames, outside
Git metadata and private runtime. Existing symbolic links in configuration or
managed path ancestry, hard-linked config files, file/directory type collisions,
and incompatible existing layouts are rejected. An explicitly supplied absolute
path containing an OS symlink alias must use its real path instead.

A fresh init refuses to adopt any preexisting generated, notes or runtime target,
even an empty directory. Unrelated siblings, source files, repository README and
root `.gitignore` are untouched. Config and managed files are created exclusively,
never overwritten. An exact validated rerun is a no-op: generated content, human
notes, decisions and runtime checkpoints are preserved. A changed config requires
manual review/editing of the JSON file; init has no force/overwrite flag. After an
intentional edit, `config validate` checks it without creating a new layout.

Initialization takes an exclusive `.contextory-init.lock` beside the config,
creates the separated layout, then writes the configuration last. Caught failures
attempt to remove only newly created files and empty directories. No existing
file is reset. A process kill can leave a lock or an incomplete unowned layout;
review those entries manually before retrying. There is no automatic stale-lock
stealing, directory adoption, config migration, or reset. This initializer is not
a general transaction engine or defense against a hostile process changing local
filesystem ancestry concurrently. Durable runtime checkpoint recovery is separate.

New private runtime directories request POSIX mode `0700`; files request `0600`.
Platform/ACL behavior varies. The nested `.gitignore` protects untracked runtime
contents without modifying the user's root ignore file; Git cannot hide files
already tracked or force-added by a user. Do not commit runtime data. Contextory
never runs Git, commits, pushes, downloads attachments, publishes, or calls an AI
service during initialization. Filesystem permissions and ignore rules are not
encryption, a secret store, or a complete export/privacy policy.

## Limits are explicit configuration

- `--batch-size`: 1–100, default 50, maximum items requested per connector page
- `--repetitions`: 1–10,000, default 1, maximum bounded processing passes in a future run
- `--max-tickets`: 1–10,000,000, default 1,000, maximum distinct tickets in a future run
- `--max-duration-seconds`: 1–604,800, default 300, wall-clock stopping budget for a future run

All four must be finite positive integers. There is no zero/unlimited sentinel.
The runner honors the earliest applicable limit and reports bounded or
partial retrieval instead of claiming completion. The sync/resume scheduler enforces
configured limits. An external caller using connector primitives directly must
supply and enforce its own limits.

## Local API-token authentication

The 19 October 2026 owner decision supersedes OAuth; see
[ADR 0002](decisions/0002-jira-authentication-proposal.md).
New Jira configs record `authentication: { "method": "api-token", "state": "pending" }`.
For compatibility, `pending` remains the stored state, but it does not require
a separate setup command: sync/resume automatically uses `CONTEXTORY_JIRA_EMAIL`
and `CONTEXTORY_JIRA_API_TOKEN` from the process environment. This also works for
existing pending configs without rewriting them. The user or password manager
supplies values without plaintext persistence. See
[local setup and rotation](jira-authentication.md).

As an advanced option, `--credential-reference env:WORK_JIRA` records
`{ "method": "api-token", "state": "external-reference", "credentialReference": "env:WORK_JIRA" }`.
This selects `WORK_JIRA_EMAIL` and `WORK_JIRA_API_TOKEN` instead of the defaults.
The reference is a variable-name prefix, never a credential. Explicit references
always take precedence; missing or invalid custom values never fall back to the
default pair. For an existing config, use
`contextory config set-credential-reference --credential-reference env:WORK_JIRA`.
Set `env:CONTEXTORY_JIRA` to return to the default pair.

Initialization, validation and inspection remain network-free and do not read
credentials. Sync/resume resolves them in memory and performs source-bound Jira
reads. A configured reference alone proves neither authentication nor permission.
There is no Contextory server or automatic token renewal.

Schema version 1 remains the pre-release format. Legacy `oauth2-3lo` and
methodless Jira authentication normalize to `api-token` / `pending`, discarding
old authentication references instead of reinterpreting them as API tokens.
Reading a legacy file does not rewrite it. Source scope, paths, limits, runtime
state, output and human notes are preserved. Supply the default environment
variables and run sync/resume; no reference migration is needed. The fixture
uses `{ "state": "not-required" }`.

Never put email/token values into arguments, shared configuration, logs, generated
knowledge, runtime state, Git or packages. Unknown credential fields are rejected;
a value disguised as ordinary JQL or a path cannot always be recognized, so do
not put secrets there either. Tenant/scope details and exported source content
also require appropriate sharing judgment.

## Validate and inspect

```sh
contextory config validate --config contextory.config.json
contextory config inspect --config contextory.config.json
contextory config inspect --config contextory.config.json --show-values
```

Validation checks the schema, safety rules and existing path ancestry, without
creating paths or checking network access. It can validate a hand-authored config
before initialization; it does not assert that managed directories already exist.
The schema version is exactly 1. Invalid JSON, files larger than 1 MiB, unknown
fields, missing fields and newer versions fail closed without parser excerpts,
input values or implicit migration. Errors never echo arbitrary arguments.

Default inspection shows connector, scope kind, authentication method/state, layout mode,
limits, links-only attachments and readiness. It redacts instance, URL, exact
scope, custom paths, field ID and credential reference. For an explicit local
review, `--show-values` displays effective source/scope/layout values while always
redacting the credential reference. Do not paste that output into public logs.
Inspection reports `default-environment-unverified` for pending configs and
`external-reference-unverified` for explicit references. It does not inspect
environment values, so neither state claims credentials are present.
A valid config does not establish resolved credentials or source access;
Jira sync/resume performs those checks.
`--show-values` is not accepted by `config validate`.

The TypeScript API is exported from `src/config/index.ts`: `createConfig`,
`validateConfig`, `initialize`, `loadConfig`, `inspectConfig`, the label-only
`jiraCredentialReference`, `DEFAULT_JIRA_CREDENTIAL_REFERENCE`, and the optional
`setCredentialReference`. Input validation
returns a new known-shape object; it does not silently normalize source intent.
The on-disk example below records the approved method without any secret:

```json
{
  "schemaVersion": 1,
  "source": {
    "connector": "jira-cloud",
    "instance": "example-cloud-id",
    "siteUrl": "https://example.atlassian.net",
    "scope": { "kind": "project", "value": "DEMO" }
  },
  "authentication": { "method": "api-token", "state": "pending" },
  "output": {
    "mode": "code-repository",
    "generated": "knowledge/contextory/generated",
    "notes": "knowledge/contextory/notes"
  },
  "runtime": { "directory": ".contextory" },
  "limits": {
    "batchSize": 50,
    "repetitions": 1,
    "maxTickets": 1000,
    "maxDurationSeconds": 300
  },
  "attachments": "links-only",
  "fields": {}
}
```
