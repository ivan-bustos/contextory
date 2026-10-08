# Jira retrieval and discovery boundary

Tracks [#8](https://github.com/ivan-bustos/contextory/issues/8) and the paginated
retrieval portion of [#9](https://github.com/ivan-bustos/contextory/issues/9).
These are fixture-tested adapter components, not a usable live Jira sync command.
Authentication is deliberately unsupported until [#7](https://github.com/ivan-bustos/contextory/issues/7)
is decided and implemented. No credentials are read, stored, created or sent by
this batch. The CLI does not instantiate a live Jira transport.

## Construction and source scope

`JiraConnector` implements the vendor-neutral `Connector` interface. It receives
an explicit stable cloud ID, a credential-free HTTPS site origin, exactly one
project key or an unchanged JQL string, optional `customfield_<digits>` acceptance
criteria mapping, and an injected `JiraTransport`. The site origin supplies human
source links; the stable cloud ID supplies source identity. `scopeId` is
`configured`; account-wide project discovery is not claimed. `discoverScopes`
shows the configured selection without verifying live access.

The injected transport is a testing/integration boundary. A future production
transport must bind requests to the approved cloud ID and endpoint, reject unsafe
redirects, cap HTTP bodies, handle selected authentication privately, and never
follow source-provided URLs. Supplying a callback does not authenticate a user.
`authenticate()` returns `unsupported`, including when given a credential
reference. This preserves the distinction between tested retrieval algorithms and
an implemented secure login. Do not wire arbitrary callbacks into an end-user CLI.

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
work. A partial response alone is not a persistent failed-work queue. The source
checkpoint is not committed by this implementation.

Jira search is not a point-in-time snapshot. It may lag recent writes; concurrent
changes can require another scan. Even a completed accessible listing cannot prove
deletion or satisfy the later reconciliation ticket. Completion describes page
traversal, not atomic source consistency or completeness of nested fields.

## Details, comments and explicit gaps

Details use an allowlisted field selection and reject responses for a different
immutable ID. Source errors are generic and redacted. Missing/unsupported rich
fields stay explicit in normalized records. Comments are fetched independently
from `/issue/{id}/comment`, ordered by creation, through every accessible page.
Changing totals, duplicates, empty nonfinal pages, malformed records, invalid
offsets and later access failures retain partial coverage and earlier evidence.
Offset pagination cannot guarantee a snapshot under simultaneous edits; missing
comments do not establish deletion. Normalization preserves edit timestamps.

Relationships and incremental change tracking return explicit unsupported gaps;
these are separate roadmap tickets. The shared `readScopeSnapshot` consumer
hydrates comments through this adapter and preserves the unsupported relationship
state. Inspect nested collection/field states even when top-level listing is
complete. See [normalization](jira-normalization.md) for rich-text limitations.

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
copied into diagnostics. A future OAuth layer can report token expiry from trusted
local metadata without claiming every 401 proves expiry.

## Verification and references

Synthetic tests cover multi/empty/moving pages, resumable checkpoints, invalid
cursors, blocked projects, malformed JQL, per-ticket denial, independent comment
pagination, source identity, rate limits, Retry-After budgets, transient failures,
timeouts and cancellation. No test contacts Jira or requires credentials.

Current Atlassian references inspected 8 October 2026:

- [Enhanced search and consistency](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
- [Accessible comment pagination](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)
- [Rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)
- [Issue retrieval](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/)

These implementation defaults are conservative, reversible choices for the ticket
acceptance criteria, not additional claims about owner-selected product policy.
