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
implemented for the offline fixture and local Jira CLI. Review
remains later work. See [bounded sync](sync.md).

`src/config` owns versioned, credential-free configuration and no-clobber init.
`src/connectors/jira` owns normalization, paged retrieval and the source-bound
API-token transport. The owner selected local email + scoped API-token auth on
19 October 2026, superseding OAuth. There is no Contextory server, callback,
client secret or refresh-token lifecycle.

`src/connectors/jira/token-session.ts` supplies the authenticated connector
factory. The CLI uses `CONTEXTORY_JIRA_EMAIL` and `CONTEXTORY_JIRA_API_TOKEN` by
default, or resolves an explicit `env:NAME` from `NAME_EMAIL` and `NAME_API_TOKEN`
without fallback. It constructs `JiraConnector` → `JiraSyncSource` → `runSync`.
Configuration stores no credentials; pending and normalized legacy OAuth configs
use the default pair without rewriting the file or reusing old references.
Missing or invalid environment values fail closed. An unauthenticated tenant lookup checks the configured
site/cloud ID before credentials are sent to the fixed Atlassian gateway;
authenticated server information confirms site identity, and `/myself` verifies
an account before source reads.

[ADR 0002](decisions/0002-jira-authentication-proposal.md) records the replacement
and [authentication](jira-authentication.md) explains local setup and rotation.
Mock tests do not establish real account acceptance; #17 remains a live gate.
Jira relationship mapping and durable work/output remain reusable APIs; see
[snapshot export](snapshot-export.md).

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
