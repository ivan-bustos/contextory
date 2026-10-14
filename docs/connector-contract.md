# Normalized source and connector contract

Implements [issue #5](https://github.com/ivan-bustos/contextory/issues/5) under
[ADR 0001](decisions/0001-foundation.md). This is an in-process TypeScript contract
and a synthetic adapter, not a live integration, authentication choice, persistent
state implementation, or completed `sync` command.

## Stable identity and source content

`src/core/model.ts` has no vendor-specific types. A ticket identity is the exact
tuple `(connector, instance, immutableId)`. `instance` is a stable tenant/source
identifier chosen by the adapter, not a mutable project name. Adapters must
document its canonicalization and keep it stable across URL changes. The mutable
`displayKey` is separate. `sourceIdentityKey` uses JSON tuple encoding rather than
ambiguous delimiter concatenation. Its shape is structurally compatible with the
OKF exporter's identity and hashed filenames; core does not import the exporter.

Tickets retain title, description, configured acceptance criteria, source status,
timestamps, source URLs, comments, relationships, attachment metadata, vendor
metadata, and evidence. Source status is not verification or a human decision.
Comments retain immutable IDs scoped to their parent ticket; their evidence
subject includes both. Relationship kinds are an open vocabulary; preserve an
unknown type, its source type, direction, target identity and vendor metadata
rather than guessing or dropping it. Cross-instance and cross-connector targets
are allowed even when they cannot currently be resolved.

Source timestamps use ISO 8601 with an explicit offset. Text is plain text or
Markdown, not executable HTML. Rich source formats need a deliberate adapter
conversion; unsupported conversion must be visible. URLs are ordinary HTTP(S)
source links without embedded credentials. Attachments carry IDs, filename, media
type, size if available and links only; no binaries are fetched or executed.

## Missing is not empty

Every normalized field is explicit:

- `available` has a value, including a known-empty string.
- `partial` has the value that was retrieved and nonempty diagnostics.
- `missing`, `unconfigured`, `inaccessible` and `unsupported` have a diagnostic
  and no pretend value.

Acceptance criteria are mapped by a configured source field ID, never guessed
from a display name. Collections likewise distinguish `complete` (including an
empty array), `partial` (items plus diagnostics), `unsupported`, `inaccessible`,
`unavailable`, and `not-requested`. A missing comments payload is not evidence
that a ticket has no comments. `assertNormalizedTicket` validates these shapes,
identities, timestamps, evidence subjects, URLs and finite JSON metadata at the
adapter boundary. Invalid required shapes fail; unavailable optional source
values use explicit states.

Preserve source-specific fields in vendor metadata without allowing them to
replace normalized fields. The fixture uses separate `metadata` and `fields`
maps so even overlapping vendor keys survive. Metadata is not a raw HTTP dump:
real adapters must exclude credentials, cookies, headers and other secrets before
constructing normalized records. The generic model cannot infer which arbitrary
vendor values are secret. Scope/export permission and redaction remain separate
configuration requirements.

## Read-only adapter boundary

`src/connectors/contract.ts` defines `Connector`:

| Member | Contract |
| --- | --- |
| `id`, `instance`, `capabilities` | Stable source identity and explicit supported, partial, or unsupported capabilities |
| `authenticate` | Check access using an optional opaque credential reference; never return credentials |
| `discoverScopes` | Paged source scopes with source-local stable IDs |
| `listTickets` | Paged normalized tickets in a scope |
| `listComments` | Independently paged comments for an immutable ticket identity |
| `listRelationships` | Independently paged explicit relationships |
| `discoverChanges` | Changes plus a checkpoint, or an explicit capability/access gap |

Authentication method selection is adapter-specific. Jira uses the approved
OAuth 2.0 (3LO) boundary described in [ADR 0002](decisions/0002-jira-authentication-proposal.md)
and [OAuth setup](jira-oauth.md). Its grant/session components and source-bound
transport are tested with simulated credentials; real app/service setup, CLI
login wiring, consent and live verification remain separate gates. Credential
references name externally managed material; tokens, passwords and headers are
not contract payloads. The fixture needs no authentication and refuses
credential-reference requests. There is no network, credential, filesystem, or
write API in the fixture.

Source API details, offsets, rate-limit handling, retries, scope restrictions and
permission diagnostics belong in the adapter. An adapter returns operational
failures as explicit gaps; unexpected programmer errors may throw. Aborted
requests throw and must not be persisted as successful empty results. Core does
not automatically fall back from a gap to another retrieval mode.

## Pagination, partial retrieval and changes

`Page<T>` is either a data page or an explicit gap. A data page has `items`,
`coverage` and `nextCursor`. `coverage: complete` describes that response, not the
entire result set. Continue while `nextCursor` is non-null, even for an empty page.
Partial pages must carry diagnostics. A null cursor on a partial page does not
claim complete retrieval. Cursor strings are opaque to core; adapters validate
their instance/resource binding and freshness. The fixture uses source-bound,
resource-bound synthetic cursors for its fixed dataset, not persistent change
checkpoints or a production cursor design.

`collectPages` drains independent paged operations and preserves every received
item. If a later page is inaccessible or unavailable, the result remains partial
with those items. Empty/repeated cursors terminate with a pagination diagnostic,
never false completion. A gap on the first request remains a gap. It does not
invent a default empty array or infer deletion from missing data.

`readScopeSnapshot` demonstrates a vendor-independent consumer. It drains ticket,
comment and relationship pages, checks identities and duplicate immutable ticket
IDs, and returns tickets with explicit nested collection states. A complete
ticket listing is not a claim that every nested collection was available. Callers
must examine nested states before deciding they have a complete source snapshot.

Change discovery declares supported `cursor` and/or `updated-since` modes. Its
`pageCursor` is only for pagination; `since` is the committed change checkpoint.
The returned checkpoint may be committed only after all pages and corresponding
processing complete successfully. A partial/gap response cannot advance durable
state or prove deletion. Deletion and lost access are distinct change kinds.
The fixture supports neither change mode and returns `unsupported` for supplied
change cursors. It never returns an empty change set to disguise that gap.
Persistence, retry policy and checkpoint transactions belong to later work.

## Evidence for downstream decisions

An `Evidence` reference includes its ticket/comment subject, source version (or
explicit missing state), observation time, source URLs and a SHA-256 content hash.
Store these references alongside a decision to identify exactly which observed
content it used, including comment IDs and versions.

`canonical-json-v1` hashes UTF-8 JSON with object keys sorted in JavaScript string
order. Array order and text bytes are significant; JSON number serialization
applies. Cycles, undefined, nonfinite numbers, sparse arrays, symbol keys and
non-plain objects are rejected. Equivalent property insertion order does not
change a hash. This is a named Contextory normalization, not a claim to implement
an external canonical-JSON standard. Changes to normalization require a new name.

The fixture hashes each normalized source record before attaching its evidence.
Ticket hashes cover the base ticket snapshot, including explicit not-requested
markers for separately paginated comments/relationships. Each comment has its own
evidence hash. Hydrating those collections does not rewrite the base ticket's
evidence. Observation time and source revision are recorded outside the hashed
content, so re-observation alone does not manufacture a content change. Version
changes can still be detected independently. `createEvidence` clones references
so later adapter mutation does not rewrite already returned evidence. Hashes
identify content; they do not establish authenticity or human verification.

## Fixture and conformance checks

`src/connectors/fixture.ts` is a deliberately non-Jira synthetic storyboard source.
The reusable `connectorConformance` suite in `tests/connector-conformance.ts` is
registered in `tests/adapter-conformance.test.ts` for Storyboard, Jira on an
in-memory transport, and Storyboard with unsupported optional capabilities.
Provider-specific expectations live in `tests/adapter-conformance-fixtures.ts`:
authentication, scope IDs, ticket counts and change modes are not hardcoded in
the shared assertions. The same core reader and exporter validate all adapters.

The shared suite covers authentication/capability declarations, independent
pagination, immutable ticket/comment identities, unknown relationships,
source-linked export, deterministic bytes, supported and unsupported change
modes, partial/gap versus known-empty results, foreign cursors and cancellation.
`tests/connector.test.ts` retains model and consumer edge cases. Provider-specific
tests add normalization, source binding, transport bounds, retries, redaction,
moving listings and durable checkpoint behavior. Passing fixture checks alone
does not prove live authentication, rate limits or source completeness.
See the [adapter development guide](adapter-development.md) for clean setup,
fixture registration, the `Connector`/`SyncSource` distinction and compatibility
requirements.

Run all checks with `npm run check`, or compile and run only contract tests with:

```sh
npm run typecheck
npm exec -- tsc
node --test dist-tests/tests/connector.test.js dist-tests/tests/adapter-conformance.test.js
```
