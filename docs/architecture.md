# Architecture and CLI contract

`src/cli` handles arguments/presentation; `src/core` holds vendor-neutral contracts;
`src/connectors` adapts source APIs; `src/export` handles the pinned OKF profile
and deterministic normalized-snapshot bundles. `src/state` owns recoverable JSON
checkpoints and exclusive run leases; `src/output` coordinates protected staged
writes and verified completion receipts. Future `src/analysis` covers opt-in AI
and `src/review` fixed-snapshot code review; neither currently has product code. Core must not import vendor API types or AI.

The CLI supports help/version and validated noninteractive initialization plus
configuration inspection. See [the configuration contract](configuration.md) for
exact flags, schema, safety checks and redaction. Help/version do not read
credentials or runtime state, access the network, or change Git. Configuration
commands are local-only. Bounded sync, resume, pause and redacted status are
implemented for the offline fixture CLI and reusable source integration. Review
remains later work. See [bounded sync](sync.md).

`src/config` owns versioned, credential-free configuration and no-clobber init.
`src/connectors/jira` owns pure rich-text/record normalization and source-specific
paged retrieval, reusable OAuth 2.0 (3LO) components, and a source-bound transport.
OAuth is the accepted Jira method; configuration records it without storing any
credential. A trusted confidential service owns authorization-code exchange and
the app secret. An external resolver supplies access-token sessions; the source
boundary verifies the configured cloud ID/site and required read scope before
allowlisted Jira reads. All integration tests use simulated credentials.

`src/connectors/jira/oauth-session.ts` exposes `JiraOAuthSession` and
`createAuthenticatedJiraConnector`; callers explicitly inject the external
credential resolver and fetch implementation. The factory requires a validated
Jira OAuth external reference and fails closed while configuration is pending.

The shipped CLI does not instantiate the OAuth components, resolve references,
launch a browser/callback server, or create a live transport. No real app, service
deployment or credential storage has been configured. The service boundary is a
security requirement, not an owner-approved hosting choice. Access tokens expire;
there is no offline access or refresh implementation. See
[ADR 0002](decisions/0002-jira-authentication-proposal.md) and the
[retrieval boundary](jira-retrieval.md). Jira relationship mapping and durable
work/output are implemented as reusable APIs; see [snapshot export](snapshot-export.md).
The `src/sync` layer coordinates bounded discovery, retrieval, durable export and
progress, with private rebuildable normalized caches separated from metadata-only
state. Jira incremental discovery uses overlapping time windows, while the
`src/reconciliation` layer requires complete authoritative scans before recording
conservative missing candidates. Absence never silently deletes a concept.
See [incremental detection](incremental-sync.md), [reconciliation](reconciliation.md)
and the [first live-release gates](first-export.md).

The `src/retrieval` layer loads a bounded portable archive, validates exact bytes
and declared membership, rebuilds a derived passage/relationship index, and offers
deterministic lexical retrieval plus exact version lookup. New normalized exports
include a content-addressed historical archive in the recoverable output transaction.
Neither retrieval nor evidence lookup reads private state, contacts Jira/AI, or
asserts remote freshness/permissions. See [retrieval](retrieval.md). Shared source
adapter development and conformance are documented in the [adapter guide](adapter-development.md).

The local package name/command is provisional `contextory`, version 0.0.0, private.
Registry availability and future publication are separate decisions. `npm exec
--package <local-tarball> -- contextory --help` is the supported packaging smoke
path (equivalent to npx local package execution), not package publication.
