# Jira retrieval and discovery boundary

Tracks [#8](https://github.com/ivan-bustos/contextory/issues/8) and the paginated
retrieval portion of [#9](https://github.com/ivan-bustos/contextory/issues/9).
The local Jira CLI wires these components into bounded sync/resume using local
email + scoped API-token credentials. Deterministic tests exercise simulated
credentials and transport responses; live account acceptance remains open in
[#17](https://github.com/ivan-bustos/contextory/issues/17). See
[authentication setup](jira-authentication.md).

## Construction and source scope

`JiraConnector` implements the vendor-neutral `Connector` interface. It receives
an explicit stable cloud ID, a credential-free HTTPS site origin, exactly one
project key or an unchanged JQL string, optional `customfield_<digits>` acceptance
criteria mapping, and an injected `JiraTransport`. The site origin supplies human
source links; the stable cloud ID supplies source identity. `scopeId` is
`configured`; account-wide project discovery is not claimed. `discoverScopes`
shows the configured selection without verifying live access.

The injected transport remains a testing/integration boundary. An arbitrary
callback does not authenticate a user. Without the configured API-token session
boundary, `authenticate()` reports authentication as unsupported; fixture
retrieval can still exercise the adapter algorithms without implying live access.

## Source-bound API-token reads

`src/connectors/jira/token-session.ts` provides the authenticated connector
factory for validated Jira `api-token` configuration. Pending configs select the
default `env:CONTEXTORY_JIRA` label; explicit custom references take precedence
without fallback. The CLI resolves the selected pair from the process environment;
embedding callers supply an explicit credential resolver and fetch dependency.
Credential objects and authorization headers must never be logged or serialized.

Before sending credentials, an unauthenticated lookup at the configured tenant's
`/_edge/tenant_info` must match the configured cloud ID. Authenticated
`/rest/api/3/serverInfo` at `https://api.atlassian.com/ex/jira/{cloudId}` then
confirms the configured site origin; `/myself` independently verifies an
authenticated account. Source reads remain bound to that gateway
and cloud ID, with an explicit read-route allowlist. Redirects and source-provided
request destinations are rejected; responses, timeouts and cancellation are bounded.
Source URLs are evidence links, not credential-bearing request destinations.

Credentials are user-managed email + scoped API-token values. No OAuth grant,
Contextory server, token refresh or implicit fallback exists. Missing credentials,
401/403 responses and source mismatches produce redacted failures, never empty
successful listings. A 401 cannot distinguish expired, revoked or otherwise
invalid credentials. Rotate the environment-supplied token and rerun; see
[authentication](jira-authentication.md) and [ADR 0002](decisions/0002-jira-authentication-proposal.md).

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
copied into diagnostics. A remote 401 is not proof of expiry specifically.

## Verification and references

Synthetic tests cover multi/empty/moving pages, resumable checkpoints, invalid
cursors, blocked projects, malformed JQL, per-ticket denial, independent comment
pagination, source identity, rate limits, Retry-After budgets, transient failures,
timeouts and cancellation. API-token mock tests cover source binding, access
checks, redaction and authenticated source reads. No deterministic test contacts
Jira or requires real credentials. These tests do not prove live-account access.

Current Atlassian references inspected 8 October 2026:

- [API-token authentication and current references](jira-authentication.md)
- [Enhanced search and consistency](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
- [Accessible comment pagination](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)
- [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)
- [Issue retrieval](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/)

These implementation defaults are conservative, reversible choices for the ticket
acceptance criteria, not additional claims about owner-selected product policy.
