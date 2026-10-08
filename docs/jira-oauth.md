# Jira OAuth component setup and verification

The owner-approved method is OAuth 2.0 authorization code (3LO).
[ADR 0002](decisions/0002-jira-authentication-proposal.md) records the choice.
This implementation is tested entirely with simulated credentials. No actual
Atlassian app, account grant, client secret, hosting or deployment is configured.

## Boundaries

- A trusted confidential service runs `createJiraOAuthGrant`. Atlassian's
  documented exchange requires a client secret. It must never be embedded in a
  distributed CLI or shared configuration. The host supplies a secret resolver
  from its own protected store, and authenticated user-session IDs from its server
  session. Callback parameters must not determine the logged-in host identity.
- `begin(sessionId)` generates an authorization URL and a bounded, unpredictable,
  user-bound state. `complete({sessionId, callbackUrl, signal})` consumes the
  matching state once, checks the exact registered HTTPS callback and exchanges
  the authorization code at the fixed Atlassian token endpoint.
- Pending state lives only in the service process. Restart requires a new
  authorization. Concurrent callbacks cannot reuse the same state; a new begin
  for the same host session supersedes its prior unconsumed attempt. Multi-process
  hosting requires a reviewed shared state/transaction implementation first.
- The result is an opaque `OAuthCredential`. Its private fields keep bearer values
  out of JSON, object inspection and error reports. Its authorization header
  method exists only for the trusted source-bound transport; never log that
  result. JavaScript cannot guarantee erasure of token strings from memory.
- An authenticated host-side resolver binds a `ref:NAME` to the correct owner's
  credential. The resolver is an injected capability, not a path, environment
  lookup or user-selected server address. Do not expose a resolver across users
  without enforcing ownership in the host. Shared config stores only the label.

`JiraOAuthSession` checks the token's accessible resources against the exact
configured cloud ID, HTTPS site origin and `read:jira-work` scope. Source reads
use `https://api.atlassian.com/ex/jira/{cloudId}` and an explicit read-only endpoint
allowlist. It does not use a response-provided hostname or follow redirects.
`createAuthenticatedJiraConnector(config, dependencies)` wires this session into
Jira discovery, full detail normalization and separate comment pagination.

The source session keeps its first verified credential within an authentication
generation. Explicit reauthentication starts a new generation. Delayed older
verification and source responses cannot replace or invalidate a newer session.
401/403 invalidation also prevents pending verification from reviving that token.

## Least privilege and failures

Only classic `read:jira-work` is requested and accepted. No unrelated identity,
write/admin or `offline_access` scope is requested. There is no refresh token,
automatic renewal or silent API-token fallback. The implemented project, search,
issue and comment endpoints document this recommended read scope. Browse Projects,
issue-level security and comment visibility restrictions still apply.

Locally expired credentials report a distinct expiry diagnostic. A remote 401
reports invalid/expired/revoked authentication without guessing which cause;
403 reports denied permission; absent/mismatched cloud ID or site and missing/
expanded scopes fail before source reads. A 404 remains missing-or-inaccessible.
Remote error bodies, headers other than bounded retry hints, arbitrary thrown
exceptions, authorization codes, bearer tokens and client secrets are not copied
into diagnostics or normalized source records. Source-authored ticket text can
itself contain confidential data; credential isolation is not content DLP.

Requests, secret resolution, credential resolution and streamed bodies are bounded
by timeouts and cancellation. Token exchange responses default to 64 KiB; source
responses default to 4 MiB. Both readers also cap response chunks, including empty
chunks, to prevent unbounded allocation or timer starvation. Exceeded limits fail
explicitly. Retry-After from source verification is preserved through the bounded
requester, so rate limits are never retried early just because verification occurs
before discovery. Authorization-code exchanges themselves are not blindly retried.

## Future real setup, separately authorized

1. Choose app ownership, confidential-service hosting, its registered HTTPS callback,
   distribution settings and the CLI-to-service protocol. Review host session/CSRF,
   secret storage, user-to-reference access control and revocation handling.
2. With separate authorization, register one distributable Atlassian 3LO app and
   only the required read scope. Keep its client secret in the confidential host's
   protected store. Do not ask each CLI user to register an individual app.
3. Wire injected fetch and resolvers to that reviewed service. Configure the exact
   intended Jira cloud ID and HTTPS site origin. Run an explicitly authorized
   integration test with that test site's user consent and restricted permissions.
4. For access-token expiry or replacement, run a fresh user-authorized grant, update
   the protected external reference, and call `authenticate()` again. The session
   must validate the new token's source/scope before using it. Remove the reference
   and revoke the grant through Atlassian when access is no longer needed.
5. For client-secret rotation, replace the confidential host's protected secret and
   verify a new grant; never write either old or new secret to this repository,
   generated knowledge, logs or client configuration. The injected secret resolver
   retrieves the current value for each new exchange.

These steps describe required setup; this change does not perform or authorize
it. `init` and `config` remain network-free, and no CLI login, callback server,
live sync command or production service is included. This distinction separates
mock-tested code completion from a deployable, live-verified product.

## Tests and sources

`tests/jira-oauth-grant.test.ts` covers the confidential grant protocol and secret
redaction. `tests/jira-oauth-session.test.ts` covers resource identity, permission,
expiry, replacement races, endpoint confinement, response limits, cancellation,
and the complete mocked grant → credential reference → ticket/comment snapshot.
All HTTP and credential providers are injected fakes; no Jira account is used.

- [Atlassian OAuth 2.0 (3LO) flow and resource routing](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/)
- [Distributed-integration authentication guidance](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/)
- [Jira endpoint permissions and scopes](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/)

Sources checked 8 October 2026.
