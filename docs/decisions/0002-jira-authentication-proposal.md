# ADR 0002: Jira authentication proposal

Status: PROPOSED, owner decision pending. Tracks
[#7](https://github.com/ivan-bustos/contextory/issues/7). This document does not
approve a provider setup, grant access or claim implemented authentication.

## Recommendation for the distributable Contextory CLI

Use one distributable OAuth 2.0 authorization-code (3LO) integration, with explicit
user consent and the minimum read access required by the implemented endpoints.
Keep credentials and any refresh material outside shared config, generated
knowledge, logs and package contents. The existing credential-reference boundary
is suitable for isolating future secret retrieval; it is not a credential store.

Atlassian's current guidance recommends 3LO for integrations. It distinguishes
simple personal scripts using API tokens from distributable cloud apps and warns
that collecting customer API tokens or asking customers to create individual
3LO apps does not comply with its cloud-app requirements. Consequently the
implementation must not silently choose an API-token onboarding flow for the
intended distributable product.

## Alternatives and implications

A personal-only script could use the documented API-token approach, but that is a
different product scope and needs an explicit owner choice. It should not become
the default customer integration. Scoped API tokens also use the Atlassian API
gateway and cloud ID, not an assumed tenant-host authentication endpoint.

The 3LO route needs a separately reviewed application registration, callback/
authorization design and approved secret-storage strategy appropriate for a local
CLI. Do not embed a confidential client secret in a distributed package. Verify
Atlassian-supported native/public-client or mediated-server options before
implementing the flow; do not assume PKCE, device authorization or loopback
callbacks are supported simply because another provider supports them.

Read access remains bounded by Browse Projects, issue-level security and comment
visibility permissions. OAuth scopes do not override these permissions. The
current enhanced search/detail/comment documentation recommends classic
`read:jira-work`; additional identity/resource checks and granular alternatives
must be mapped to the exact final endpoint set, rather than granting write/admin
or unrelated account scopes. No scope grant or app registration is performed now.

## Completion gate

Until the owner accepts the product choice and the supported flow is designed and
tested, #7 stays open. The Jira adapter's `authenticate` method returns unsupported.
The mocked request seam tests retrieval without claiming real authentication.
A complete implementation must verify source identity, secure secret retrieval,
redacted diagnostics, authorization failures, expiry/rotation, and an explicitly
configured live test if one is authorized. Authentication code tests alone do not
prove that a registered application can authenticate a real test source.

## Sources checked 8 October 2026

- [Atlassian basic-auth guidance and app warning](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/)
- [OAuth 2.0 (3LO) integration guide](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/)
- [Scoped API token routing](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
- [Jira REST authentication and permissions](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/)
