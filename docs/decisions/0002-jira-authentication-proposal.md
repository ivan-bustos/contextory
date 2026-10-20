# ADR 0002: Jira authentication decision and replacement

Status: OAuth decision of 8 October 2026 SUPERSEDED on 19 October 2026.
Current decision: local Atlassian email + scoped API token, without a Contextory
server. The historical filename remains for stable links.
Tracks [#7](https://github.com/ivan-bustos/contextory/issues/7); live acceptance
remains [#17](https://github.com/ivan-bustos/contextory/issues/17).

## History

On 8 October the owner accepted OAuth 2.0 (3LO) implementation with simulated
credentials. The proposed confidential service was never registered or deployed.
On 19 October the owner discarded that architecture and selected local token
authentication. OAuth grant/session runtime and its hosting requirements are
removed, rather than retained as a parallel onboarding path.
On 20 October the owner approved default environment variable names to remove the
separate credential-reference setup step; explicit custom references remain optional.

## Current decision

- Jira config uses `method: "api-token"`, with `pending` or `external-reference`
  state. New and existing `pending` configs use `CONTEXTORY_JIRA_EMAIL` and
  `CONTEXTORY_JIRA_API_TOKEN` without another setup command. Optional `env:NAME`
  references select `NAME_EMAIL` and `NAME_API_TOKEN` in the local process
  environment, taking precedence without fallback. Shared configuration stores
  no credentials and needs no rewrite to use the defaults.
- Users or password managers supply credentials locally. Contextory does not
  persist plaintext credentials or use a Contextory server. Email/token values
  never belong in command arguments, shared config, logs, runtime state, portable
  knowledge, Git or packages.
- The authenticated session verifies site/cloud identity and credentials before
  bounded, allowlisted reads at Atlassian's scoped-token gateway. No redirect or
  issue-provided URL becomes an authenticated destination.
- The CLI wires the connector into bounded sync/resume with existing recovery,
  output protection and durable queues. Config/status and local retrieval remain
  offline. Failure does not masquerade as successful emptiness.
- Legacy OAuth and methodless references normalize to pending default-environment
  authentication. They are never interpreted as API tokens. Supplying the default
  variables or optionally selecting a custom reference preserves source/scope,
  limits, paths, runtime data, output and notes.

## Consequences and limits

Users manage token creation, scopes, expiry, rotation and revocation in their own
Atlassian accounts. There is no token refresh or scope introspection. Environment
injection avoids a plaintext store but is still exposed to sufficiently privileged
local processes. See [authentication](../jira-authentication.md) for commands,
endpoint-derived read scopes, source-binding checks and operational safeguards.

Atlassian supports Basic authentication for scripts and prohibits Marketplace
customer-token collection; broader guidance warns about token-collecting apps.
That guidance says its standards also apply beyond public Marketplace listings.
The reviewed guidance does not explicitly resolve independently distributed
local-only CLI use with direct Atlassian requests. This decision claims no
Atlassian approval or exemption. The linked authentication guide records the
primary sources and review date.

Unit/mock/package checks do not prove actual account access or live export
acceptance. #17 stays open for separately authorized real-account verification.
[#18](https://github.com/ivan-bustos/contextory/issues/18) remains separate.
This decision does not authorize account changes, credential creation, deployment
or package publication.
