# Jira retrieval and discovery boundary

Tracks [#8](https://github.com/ivan-bustos/contextory/issues/8) and the paginated
retrieval portion of [#9](https://github.com/ivan-bustos/contextory/issues/9).
These are fixture-tested adapter components, not a usable live Jira sync command.
The owner approved OAuth 2.0 (3LO) for [#7](https://github.com/ivan-bustos/contextory/issues/7)
on 8 October 2026. Reusable grant/session and source-bound transport components
are implemented and tested with simulated credentials. No real app has been
registered or connected; deployment setup and CLI login remain pending. The CLI
does not instantiate a live Jira transport or read/resolve credentials.

## Construction and source scope

`JiraConnector` implements the vendor-neutral `Connector` interface. It receives
an explicit stable cloud ID, a credential-free HTTPS site origin, exactly one
project key or an unchanged JQL string, optional `customfield_<digits>` acceptance
criteria mapping, and an injected `JiraTransport`. The site origin supplies human
source links; the stable cloud ID supplies source identity. `scopeId` is
`configured`; account-wide project discovery is not claimed. `discoverScopes`
shows the configured selection without verifying live access.

The injected transport remains a testing/integration boundary. An arbitrary
callback does not authenticate a user. Without the configured OAuth session
boundary, `authenticate()` reports authentication as unsupported; fixture
retrieval can still exercise the adapter algorithms without implying live access.

## Source-bound OAuth reads

`src/connectors/jira/oauth-session.ts` exports `JiraOAuthSession` and
`createAuthenticatedJiraConnector(config, dependencies)`. The factory accepts a
validated Jira config with an OAuth external reference; pending setup fails
before any external call. Its dependencies must explicitly supply
`resolveCredential(reference, signal)` and `fetch`. There is no ambient credential
lookup or default live transport.

The session receives the explicit `instance`, `siteUrl`, `credentialReference`,
resolver and fetch implementation, with optional timeout/response-size limits.
Its `authenticate()` verifies source access and its bound `transport` is the
connector's request boundary. The resolver returns the opaque `OAuthCredential`
access-token object from the grant module or `undefined` when unavailable. The
host owns private session storage and the meaning of reference labels. Do not
log, serialize, or persist grant/session objects as ordinary configuration.

The implemented OAuth integration uses an external credential-reference resolver,
not an environment-variable or config-file secret lookup. A `ref:NAME` label
selects an externally managed access-token session; merely supplying the label
is not authentication. The configured cloud ID and HTTPS site origin must match
the session's accessible Jira resource, including the required `read:jira-work`
scope, before authenticated source reads proceed. Multiple accessible sites do
not authorize silently selecting a different source.

Authenticated requests use the fixed Atlassian API gateway and the selected
cloud ID. The transport restricts routes to the implemented read operations,
rejects redirects, bounds response bodies, and never follows URLs from Jira
records. Source URLs remain evidence links, not credential-bearing destinations.
Diagnostics are redacted; external resolver exceptions and response bodies must
not expose access tokens, application secrets, authorization codes, or labels.
Local expiry metadata can stop an expired session before a network call; a 401
still cannot establish whether the cause was expiry, revocation, or another
invalid credential. Missing, denied, expired, or source-mismatched authorization
never becomes a successful empty listing.

The authorization-code flow belongs in a trusted confidential service because
Atlassian's documented token exchange requires a client secret. Do not invoke
that flow with a real app secret in a distributed CLI, package, config, command
argument, generated knowledge, or runtime state. The library boundary does not
itself deploy a service or implement a secure session store. The only requested
scope is the classic `read:jira-work`; the implementation does not request
`offline_access`, persist refresh tokens, or refresh expired tokens. Obtain a
fresh grant when needed. See [ADR 0002](decisions/0002-jira-authentication-proposal.md)
for remaining real-app and deployment prerequisites.

## Discovery, durable queues and checkpoint limitations

`discoverTicketIds` calls enhanced Jira JQL search (`POST /rest/api/3/search/jql`)
and follows opaque `nextPageToken` values until an explicit final page. It does
not use removed legacy offset search. Project selection first checks the
configured project endpoint: a hidden/denied project must not become a successful
empty search. JQL search only sees the caller's accessible matching items; it
cannot establish whether other inaccessible matching items exist.

Discovery returns immutable IDs for a later durable queue. Callers must persist
those IDs and their processing state before advancing the returned `nextCursor`.
A checkpoint is an opaque, versioned, source/scope/resource-bound continuation,
not a durable transaction, authorization credential or reconciliation proof.
Persist it privately, do not print it. A fresh adapter can resume it, but it
expires after 24 hours and Jira itself can expire its server token sooner. Restart
invalid/expired scans; never fall back to an empty result. Local checkpoint data
is structurally validated but not a trusted/signed external input.

Checkpoints retain seen IDs and server tokens. Repeated IDs are deduplicated;
repeated/missing/contradictory tokens, malformed records or moving results remain
partial. Resource limits (100,000 IDs, 10,000 continuation tokens, 2 MB encoded
checkpoint, page size 1–100) fail closed with a diagnostic. Narrow the scope when
limits are reached. No incomplete result authorizes reconciliation or deletion.

`listTickets` is a convenience operation: discover IDs, fetch explicit detail
fields per immutable ID and normalize them. It reports per-ticket failures with
the failed immutable ID and keeps successful records. Persistent orchestration
should use `discoverTicketIds` plus `readTicket`, retaining every queued identity
until its retrieval/processing succeeds. If a detail retrieval fails, `listTickets` stops the continuation with a terminal
partial page, retaining successful records and failed-ID diagnostics. Restart that
convenience scan or use the queued API; resuming must never suppress failed detail
work. A partial response alone is not a persistent failed-work queue. The adapter
does not commit checkpoints itself. `JiraSyncSource` bridges discovery to the
bounded sync engine, which durably queues identities before advancing cursors.

Jira search is not a point-in-time snapshot. It may lag recent writes; concurrent
changes can require another scan. Even a completed accessible listing cannot prove
deletion. The [reconciliation layer](reconciliation.md) retains missing candidates
without inventing deletion. Completion describes page traversal, not atomic
source consistency or completeness of nested fields.

## Details, comments and explicit gaps

Details use an allowlisted field selection and reject responses for a different
immutable ID. Source errors are generic and redacted. Missing/unsupported rich
fields stay explicit in normalized records. Comments are fetched independently
from `/issue/{id}/comment`, ordered by creation, through every accessible page.
Changing totals, duplicates, empty nonfinal pages, malformed records, invalid
offsets and later access failures retain partial coverage and earlier evidence.
Offset pagination cannot guarantee a snapshot under simultaneous edits; missing
comments do not establish deletion. Normalization preserves edit timestamps.

Relationships are retrieved as a bounded snapshot of parent, subtask, issue-link,
and explicitly configured legacy epic fields. Incremental change discovery uses
an overlapping `updated-since` search and reports its capability as partial:
timestamp propagation is not guaranteed for every comment or relationship change.
`JiraSyncSource` compensates with initial and at-least-daily complete reads when
sync is invoked, or sooner with explicit reconciliation. See
[incremental sync](incremental-sync.md) for safe JQL composition, checkpoint rules,
the relevant-content hash, and current Atlassian coverage evidence.

The shared `readScopeSnapshot` consumer hydrates comments and typed relationships
through this adapter, retaining explicit partial/inaccessible/unavailable
collection states. Inspect nested collection/field states even when top-level
listing is complete. The durable `JiraSyncSource` bridge instead keeps failed
comment/relationship retrieval retryable rather than publishing a partial
replacement as current. See [normalization](jira-normalization.md) for rich-text
limitations.

## Bounded transport behavior

The default request policy allows three attempts, a 10-second per-attempt timeout,
a 60-second request budget, and exponential delays from 500 ms to 30 seconds.
Transport promises are raced against cancellation/timeouts even if a fixture
ignores its abort signal. Cancellation is never converted to an empty success.
Only network failures, timeouts, HTTP 429 and HTTP 5xx are retried. `Retry-After`
supports seconds or an HTTP date; a delay beyond the allowed budget returns a
retryable gap rather than retrying too early. No infinite retries occur.

HTTP 400 gives a scope/configuration diagnostic; 401 means missing/invalid/expired
authentication (these cannot be distinguished reliably from status alone); 403 is
denied access; 404 remains missing-or-inaccessible, never proven deletion. Remote
response bodies, headers, JQL errors and thrown transport exception text are not
copied into diagnostics. The OAuth session layer reports token expiry from trusted
local metadata without claiming every 401 proves expiry.

## Verification and references

Synthetic tests cover multi/empty/moving pages, resumable checkpoints, invalid
cursors, blocked projects, malformed JQL, per-ticket denial, independent comment
pagination, source identity, rate limits, Retry-After budgets, transient failures,
timeouts and cancellation. OAuth mock tests cover source binding, access checks,
redaction and authenticated source reads; grant tests use simulated app secrets
and authorization responses. No test contacts Jira or requires real credentials.
These tests do not prove that an actual Atlassian registration or deployment can
complete a live authorization flow.

Current Atlassian references inspected 8 October 2026:

- [OAuth 2.0 (3LO) exchange, scopes and gateway routing](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/)
- [Enhanced search and consistency](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
- [Accessible comment pagination](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)
- [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)
- [Issue retrieval](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/)

These implementation defaults are conservative, reversible choices for the ticket
acceptance criteria, not additional claims about owner-selected product policy.
