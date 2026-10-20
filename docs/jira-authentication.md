# Local Jira authentication

The owner selected local Atlassian email + scoped API-token authentication on
19 October 2026, replacing OAuth. No Contextory server, app registration,
callback, client secret or refresh token is required. See
[ADR 0002](decisions/0002-jira-authentication-proposal.md).

## Setup without saving credentials

1. In your own Atlassian account, create a Jira API token with scopes and a short
   practical expiry. Use the [official token instructions](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/).
   Store it in your password manager, not this repository. Review the read-scope
   checklist below. Organization policies and your Jira permissions still apply.
2. Have your password manager or a protected local session supply
   `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` to the CLI process.
   The email must be for the account that owns the token. Contextory does not read
   `.env` files or write a plaintext credential store. Do not type credential
   values into command arguments, shell history, scripts, config, logs or Git.
3. Initialize a bounded source, using your actual cloud ID and HTTPS site origin:

```sh
contextory init --connector jira-cloud --instance CLOUD_ID --site-url https://your-site.atlassian.net --project DEMO --output knowledge/contextory
contextory config validate
contextory sync --batch-size 1 --max-tickets 1 --json
contextory status --json
contextory resume --repetitions 5 --max-tickets 50 --json
```

The command examples contain labels only. Values are supplied separately by your
local environment/password manager; avoid shell tracing and environment dumps.
Environment injection is not an OS keychain: processes with sufficient local
privileges may inspect process environments or memory. JavaScript cannot promise
reliable secret-string erasure. Use a trusted machine and least-privileged token.

These default variable names work for new and existing pending configurations.
There is no separate credential-reference setup command. Legacy OAuth or methodless
authentication also uses these defaults after discarding the old reference in
memory; old references are never reused as API tokens. Reading, validating,
syncing or resuming does not rewrite the configuration file.

### Advanced: custom environment names

If you already use another variable prefix, select it explicitly at initialization
with `--credential-reference env:WORK_JIRA`, or update an existing configuration:

```sh
contextory config set-credential-reference --credential-reference env:WORK_JIRA
```

Add `--config PATH` to every command when using a nondefault configuration.
`env:NAME` resolves `NAME_EMAIL` and `NAME_API_TOKEN`; only that reference is saved.
In this example, supply `WORK_JIRA_EMAIL` and `WORK_JIRA_API_TOKEN`. Explicit
references take precedence over the defaults. If either custom value is missing
or invalid, the command fails; it never silently falls back to a different account.
To return to the default pair, set the reference to `env:CONTEXTORY_JIRA`.
The configuration update preserves source/scope, paths, limits, runtime state,
knowledge and notes. Setting a reference does not resolve credentials or
authenticate.

Only Jira sync/resume resolves credentials and contacts Jira. Help, version,
config, status, pause, retrieve and evidence remain offline. Sync/resume uses the
existing `JiraConnector`, `JiraSyncSource` and bounded `runSync` pipeline. A label
or successful config validation is not proof of access. See [sync](sync.md) for
exit codes, interruption, retry limits and protected output. Authentication
checks have separate 10-second per-operation timeouts; the sync duration limit
starts after initial authentication checks.

## Read scopes and acceptance boundary

The supported path uses a **scoped Jira API token** and an explicit cloud ID.
Unscoped tokens and direct site-URL Basic authentication are not supported by
this integration; it never falls back to sending credentials to the site origin.
Tokens are opaque, so Contextory cannot determine scope/type from their bytes.
The gateway and individual Jira endpoints enforce the supplied token's access.

Atlassian's token setup page links to the Jira scope reference. Its REST endpoint
contracts list the granular reads below (checked 19 October 2026 against the
[official OpenAPI](https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json)).
Use this endpoint-derived checklist when selecting Jira scopes; it is not a
verified walkthrough of every account's token UI. Do not assume the classic
OAuth names `read:jira-work` and `read:jira-user` are selectable API-token scopes.
No write, delete or administration scopes are needed by Contextory's routes.

- Credential check, `GET /rest/api/3/myself`: `read:application-role:jira`,
  `read:group:jira`, `read:user:jira`, `read:avatar:jira`.
- Project selection, `GET /rest/api/3/project/{projectIdOrKey}`:
  `read:issue-type:jira`, `read:project:jira`, `read:project.property:jira`,
  `read:user:jira`, `read:application-role:jira`, `read:avatar:jira`,
  `read:group:jira`, `read:issue-type-hierarchy:jira`, `read:project-category:jira`,
  `read:project-version:jira`, `read:project.component:jira`.
- Search, `POST /rest/api/3/search/jql`: `read:issue-details:jira`,
  `read:field.default-value:jira`, `read:field.option:jira`, `read:field:jira`,
  `read:group:jira`.
- Details/relationships, `GET /rest/api/3/issue/{issueIdOrKey}`:
  `read:issue-meta:jira`, `read:issue-security-level:jira`, `read:issue.vote:jira`,
  `read:issue.changelog:jira`, `read:avatar:jira`, `read:issue:jira`,
  `read:status:jira`, `read:user:jira`, `read:field-configuration:jira`.
- Comments, `GET /rest/api/3/issue/{issueIdOrKey}/comment`:
  `read:comment:jira`, `read:comment.property:jira`, `read:group:jira`,
  `read:project:jira`, `read:project-role:jira`, `read:user:jira`, `read:avatar:jira`.
- Site binding, `GET /rest/api/3/serverInfo`: no additional scope listed.

Combine required endpoint lists and remove duplicates. The project lookup is
used for project-key scope selection. Missing scopes or permissions fail closed;
no scope can grant access your account lacks. Contextory cannot inspect the token's
scope inventory and does not prove least privilege from a successful response.
The `/myself` check authenticates only; returned profile data is not exported.
Live verification of token creation, these scopes, account policy, source binding,
permitted reads and export/resume is still required by
[#17](https://github.com/ivan-bustos/contextory/issues/17).

## Transport and failures

`JiraApiTokenCredential({ email, apiToken })` keeps values out of JSON/inspection.
`JiraApiTokenSession` and `createAuthenticatedJiraConnector` live in
`src/connectors/jira/token-session.ts`; credentials are in `token-credential.ts`.
Before credentials leave the process, an unauthenticated tenant lookup at
`https://your-site.atlassian.net/_edge/tenant_info` must match the configured cloud
ID. Credentials go only to the fixed gateway
`https://api.atlassian.com/ex/jira/{cloudId}` using Basic authentication.
`serverInfo` confirms the configured site; `/myself` separately verifies an
authenticated account because server information can be anonymous.
Only then do allowlisted read operations proceed. Redirects, source-provided
request destinations, malformed bindings and unbounded response bodies are refused.

Missing environment values, invalid credentials, denied permission or a source
mismatch stop the source path with redacted diagnostics. A remote 401 does not
distinguish expiration from revocation or another invalid-credential cause.
A 403 indicates denied access; a 404 is missing-or-inaccessible, not proof of
deletion. Remote bodies, authorization headers and credential values are not
copied into diagnostics. Source-authored prose can itself contain private data;
credential isolation is not content DLP.

## Rotation, revocation and migration

Create a replacement token in your own account, update the password-manager or
session injection, then rerun sync/resume. There is no automatic renewal. A new
CLI process resolves the new values. Revoke the old token in Atlassian once no
other authorized use depends on it; removing environment values prevents local
use but does not revoke the remote token. Never put the replacement in config.
Keep normal state/output recovery intact; do not delete checkpoints or notes to
fix authentication. An embedding caller must explicitly reauthenticate to replace
its active in-memory credential.

## Atlassian policy context

Atlassian documents Basic email/API-token access for simple scripts and manual
REST calls, while recommending more secure app authentication. Its cloud-app
security rules prohibit Marketplace apps collecting customer API tokens, and
its broader integration guidance warns against token-collecting apps and says
its standards apply beyond public Marketplace listings. The
published guidance reviewed here does not explicitly settle the distinct case
of an independently distributed, local-only CLI that sends credentials directly
to Atlassian. This implementation claims neither Atlassian approval nor an
exemption, and does not interpret the guidance as a blanket ban on all local
scripts. Reassess policy before distribution or changes to data collection.

- [Basic authentication and integration notice](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/)
- [Scoped-token setup, gateway and lifecycle](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
- [Marketplace cloud-app security requirements](https://developer.atlassian.com/platform/marketplace/security-requirements/)
- [Third-party integration guidance](https://www.atlassian.com/blog/developers/building-secure-and-scalable-integrations-our-guidance-for-third-party-apps)

Mock/unit and local package tests require no real credentials and cannot prove
live account acceptance. No real account changes, token creation or publication
are performed by those tests. #17 remains open; the separate downstream work in
[#18](https://github.com/ivan-bustos/contextory/issues/18) is not completed by this
authentication change.
