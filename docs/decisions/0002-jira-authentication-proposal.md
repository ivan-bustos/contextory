# ADR 0002: Accepted Jira OAuth choice and implementation boundary

Status: ACCEPTED for the OAuth 2.0 (3LO) product choice on 8 October 2026.
Tracks [#7](https://github.com/ivan-bustos/contextory/issues/7).
Implementation and verification use simulated credentials only. Real app
registration, grants, hosting and deployment setup are not approved or completed
by this decision. The existing filename is retained for stable document links.

## Owner-approved scope

The owner accepted the recommendation to use OAuth 2.0 for Jira sign-in, following
Atlassian's distributed-integration guidance, and to build/test it with simulated
credentials before registering a real app. This accepts the authentication
method. It does not authorize creating an Atlassian app, obtaining real secrets,
granting account access, publishing a package, or deploying a service.

New Jira configuration records `method: "oauth2-3lo"`. The `pending` state now
means real setup is pending. An external reference remains an opaque `ref:NAME`
label, not proof of authentication or permission. Pre-release schema-version-1
configs without a method normalize to OAuth in memory without losing their
setup state or label and without rewriting the file.

## Why this method and a confidential service

Atlassian recommends one distributable 3LO app for integrations and warns against
collecting customer API tokens or requiring customers to register individual
apps. API-token onboarding is therefore not an implemented fallback. See
[Atlassian's integration guidance](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/).

The documented authorization-code exchange requires `client_secret`; authorized
Jira calls use the API gateway and the granted site's cloud ID. See the
[3LO guide](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/).
A distributed CLI cannot safely keep a confidential app secret. The implemented
exchange boundary is consequently for a trusted confidential service only.
This is a security necessity for the documented flow, not a separate owner
selection of a hosting provider, service URL, or deployment architecture. No
unsupported public-client, PKCE, device-code or loopback flow is assumed.

## Implemented and mock-tested boundary

- Reusable authorization-code grant components constrain the authorization and
  token endpoints, validate callback state, and keep exchange material out of
  config, portable records and diagnostics. A host must bind the authorization
  transaction to its initiating user/session.
- The fixed requested scope is classic `read:jira-work`, the read scope
  recommended for the implemented
  [search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/),
  [issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/),
  [project](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-projects/)
  and [comment](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)
  operations. No write/admin or unrelated identity scopes are requested.
- Only access-token sessions are supported. There is no `offline_access` grant,
  refresh-token persistence, automatic refresh, or refresh-token rotation.
  Expiry requires a new authorization grant; replacing an external access-token
  credential takes effect through explicit reauthentication.
- An external resolver supplies an access-token session for an opaque reference.
  The authenticated source boundary checks the configured cloud ID, site origin,
  granted read scope and expiry before bounded, allowlisted reads. Redirects and
  source-provided request destinations are refused.
- Errors remain generic and redacted. Missing credentials, denied access, expiry
  and source mismatches fail explicitly instead of returning successful emptiness.
  OAuth scope checks never override the user's Jira permissions.
- `init` and `config` remain network-free. They neither resolve credentials nor
  start a browser/callback server. There is no CLI login or live sync command.

These are reusable components and mock-integrated source reads. They do not
establish a live registration, service deployment, actual user consent, or a
usable production exporter. An injected arbitrary transport alone still does
not establish authentication.

## Deployment and live verification still required

Before a real integration, select and review service hosting, app ownership,
registered callback details, distribution settings, user/session binding, secure
secret and session storage, and CLI-to-service communication. Register the app
and request real consent only with separate authorization. Never ship a real
`client_secret` in the CLI or ask users to paste one into configuration.

A separately authorized live test must confirm app registration, callback
behavior, source binding and permitted reads against an intended Jira test site.
Simulated credentials verify the code path and failure handling, not Atlassian
registration or deployment correctness. Durable synchronization, reconciliation,
relationships and export orchestration remain separate tickets.

Sources above checked 8 October 2026. Implementation safeguards and deployment
prerequisites are distinguished from the owner's approval of the OAuth method.
