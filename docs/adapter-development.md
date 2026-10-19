# Build and verify a source adapter

This guide implements the developer path in [issue #27](https://github.com/ivan-bustos/contextory/issues/27).
It describes the current in-process interfaces, not a published plugin SDK.
A new adapter should supply normalized source facts to the same core export path;
it should not introduce a second exporter or assume Jira's fields, authentication,
scope names, pagination or change coverage.

The two examples here are `JiraConnector` with an entirely synthetic transport
and the existing non-Jira `FixtureConnector` (Storyboard). No new live provider,
credential flow, service, AI call or platform integration is added. Passing these
checks does not establish live authentication, production completeness or release
readiness. See the separate [first-export release gates](first-export.md).

## Start from a clean checkout

Use Node.js 24 LTS and npm, from the repository root:

```sh
npm ci --ignore-scripts
npm run check
```

No Jira account, app registration, environment secret or AI credential is needed.
Dependency installation may access the package registry; the adapter fixtures and
conformance tests themselves perform no network requests. `check` includes lint,
strict TypeScript checks, tests, build and locally packed-package checks. Runtime
state, credentials and downloaded attachments must not be added to the checkout.

For a shorter adapter-only loop after installing dependencies:

```sh
npm run typecheck
npm exec -- tsc
node --test dist-tests/tests/connector.test.js dist-tests/tests/adapter-conformance.test.js
```

The first test file retains model/consumer edge cases. The second registers the
same shared contract/export suite for three configurations: Storyboard, synthetic
Jira, and Storyboard without comments or relationships. Before submitting a
change, run the full `npm run check`; the focused command does not test packaging,
the durable sync engine or every provider-specific behavior.

Read these files in this order:

1. [`src/core/model.ts`](../src/core/model.ts) and
   [`src/core/validation.ts`](../src/core/validation.ts): normalized facts and
   runtime validation, including missing/partial states.
2. [`src/connectors/contract.ts`](../src/connectors/contract.ts) and
   [`src/connectors/read.ts`](../src/connectors/read.ts): read-only `Connector`,
   independent pagination and the provider-neutral snapshot consumer.
3. [`src/connectors/fixture.ts`](../src/connectors/fixture.ts): a small adapter
   with no I/O. [`src/connectors/jira/connector.ts`](../src/connectors/jira/connector.ts)
   demonstrates injected transport, bounded retrieval and opaque cursors.
4. [`tests/connector-conformance.ts`](../tests/connector-conformance.ts) and
   [`tests/adapter-conformance-fixtures.ts`](../tests/adapter-conformance-fixtures.ts):
   shared assertions and adapter-owned synthetic inputs.
5. [`src/export/normalized.ts`](../src/export/normalized.ts), then the
   [snapshot export guide](snapshot-export.md), for the common output boundary.

## Implement the `Connector` boundary

Keep source endpoints, authentication, retries, rate limits, source-specific
pagination and conversion inside `src/connectors/<provider>/`. Separate pure
normalization from transport where practical. The core imports `Connector` and
normalized data; it should not need a provider SDK or raw HTTP response.

| Member | Implementation obligation |
| --- | --- |
| `id`, `instance` | Supply a stable connector identifier and canonical source/tenant identifier. Document both; never use a mutable project name or display URL as an immutable tenant ID. |
| `capabilities` | Declare authentication and each data family's supported, partial or unsupported state. Partial/unsupported capabilities need diagnostics; change discovery also declares its supported modes. |
| `authenticate` | Check the requested externally managed credential reference, or explicitly report no authentication required. Return a result without returning credential material. |
| `discoverScopes` | Return stable source-local scope IDs and only the scope coverage actually implemented. A configured-only view can be a complete page within a partial discovery capability. |
| `listTickets` | Normalize source records in the selected scope; preserve immutable IDs and every field's explicit availability state. |
| `listComments` | Retrieve a ticket's comments independently, preserving parent identity, immutable comment IDs and evidence through all pages. |
| `listRelationships` | Retrieve typed, directed source edges with explicit targets and coverage; preserve unknown types. |
| `discoverChanges` | Return changes and a candidate checkpoint for supported modes, or an explicit gap. Do not synthesize an empty successful change feed. |

### Authentication and transport

A `credentialReference` is an opaque lookup label, never a token. A declaration
of `authentication: 'credential-reference'` does not prove a working session.
Jira's raw injected transport reports authentication unsupported unless an
authentication boundary is supplied. The conformance fixture supplies an inert
reference-checking callback, not OAuth and not a real account.

For the existing Jira implementation, OAuth 2.0 (3LO) is the approved choice.
[`createAuthenticatedJiraConnector`](../src/connectors/jira/oauth-session.ts)
provides the source-bound factory using an explicitly supplied resolver and fetch
implementation. App registration, trusted confidential-service hosting, secure
storage, CLI login wiring, consent and a live smoke test remain separate gates;
see [OAuth setup](jira-oauth.md) and [ADR 0002](decisions/0002-jira-authentication-proposal.md).
Do not put a confidential client secret in a distributed adapter or CLI.

Inject network dependencies for tests. Validate source binding before sending
credentials; allowlist read endpoints, constrain redirects and response sizes,
and bound retry count, elapsed time and rate-limit waits. Do not follow a URL
from a ticket as an authenticated request target. Return redacted diagnostics,
never raw remote bodies, headers, tokens, credential references or exception text.
Honor `AbortSignal` at entry, between pages and during transport waits. An aborted
operation must reject rather than return an empty page or advance a checkpoint.

### Normalize facts without inventing them

Identity is the exact `(connector, instance, immutableId)` tuple. Keep mutable
keys, titles, URLs and project metadata separate. Renames and project moves must
not relocate a ticket or its comments. Comment IDs are scoped to their parent;
use the shared `commentIdentity` when exporting, not a hand-built filename.

- Use `available` for an observed value, including an explicitly empty string.
  Use `partial` with a value and nonempty diagnostics when conversion is lossy.
  Missing, inaccessible, unconfigured and unsupported fields have no pretend value.
- A collection is known-empty only as `{ state: 'complete', items: [] }`.
  Partial collections retain items and diagnostics. Unsupported, inaccessible,
  unavailable and not-requested collections must remain distinguishable.
- Map acceptance criteria by an explicitly configured field ID. Do not guess a
  field from a display name, locale or another customer's configuration.
- Preserve text as supported plain text/Markdown. Make rich-text conversion
  losses visible; source HTML is not an instruction to execute code.
- Preserve source status as source status, never human verification or a decision.
  Attachments are metadata and source links only, with no content downloads.
- Allowlist source metadata needed for provenance/extensions. It is finite JSON,
  not a dump of a transport/session object. Vendor keys must not overwrite core
  fields, OKF metadata, evidence or coverage.
- Create ticket/comment evidence with `createEvidence`, recording the exact
  subject, source version or explicit absence, source URLs and observation time.
  Keep observation time outside the canonical content hash. Hydrating independent
  collections must not silently rewrite evidence for a previously observed record.
- Call `assertNormalizedTicket` at the adapter boundary. Invalid identity, unsafe
  URLs, mismatched evidence subjects and falsely complete shapes are failures,
  not reasons to discard a row silently.

See the detailed [connector contract](connector-contract.md) and existing
[Jira normalization](jira-normalization.md) for examples of deliberate mappings.

### Pagination and explicit gaps

Core treats cursors as opaque strings. Bind them to the source instance, scope,
resource and relevant configuration; version and bound their size, age and record
count. Reject foreign, malformed or expired cursors without guessing a new offset.
`pageCursor` continues a listing; it is not the committed change checkpoint.

A data page's `coverage` describes that response. Only `nextCursor: null` ends
traversal, and a terminal partial page is still incomplete. Do not stop just
because a page is empty. `collectPages` preserves earlier items when a later page
fails, and stops repeated/empty cursors with a partial diagnostic. A first-page
gap remains a gap. Expected operational failures return `inaccessible` or
`unavailable` as appropriate; unexpected programming errors may throw. A 404 or
missing search result does not by itself prove deletion.

Give tickets, comments, relationships and scope discovery independent pagination.
Do not claim an embedded first comment page is a complete collection. An upstream
unpaginated relationship snapshot can return one terminal page with multiple
edges even when `pageSize` is one; document any truncation bound and partial state.
`readScopeSnapshot` checks duplicate/wrong-instance ticket identities and hydrates
nested collections. Its complete outer ticket listing does not mean every nested
collection or field is complete.

### Relationships and change discovery

Relationship kinds are an open vocabulary. Preserve source type, label, direction,
source URLs and safe vendor metadata for unfamiliar types. Keep full target
identity when supplied. A key-only reference is unresolved, not an invented ID.
Do not fetch linked records outside the authorized scope merely to satisfy links.
The shared resolver creates local links only against the caller's supplied
inventory; external, inaccessible and unresolved targets remain explicit.
See [relationships](relationships.md).

Advertise only genuinely supported `cursor` or `updated-since` change modes.
Separate upsert, delete and inaccessible events, and document the upstream
coverage limits. A partial response or access gap cannot prove deletion or
safely advance a discovery checkpoint. Candidate checkpoints must be coupled to
durably retained discovered work, with processing/export failures remaining
retryable. Document overlap windows, expiry and required full-read compensation.
For example, Jira's timestamp mode is a partial capability even when one search
traversal returns complete pages; it requires periodic full reads for changes
whose timestamps are not guaranteed. See [incremental sync](incremental-sync.md).

## `Connector` versus the durable `SyncSource` bridge

These interfaces serve different purposes; implementing one does not implement
the other.

- `Connector` exposes read-only source operations, capabilities and normalized
  pages. `readScopeSnapshot` is a convenient in-memory reader and retains nested
  gaps for callers to inspect.
- [`SyncSource`](../src/sync/source.ts) supplies bounded scheduler discovery and
  single-identity retrieval. `discover` returns durable-queue candidates,
  `nextCursor`, coverage and an optional adapter-owned checkpoint. `read` returns
  one normalized ticket or fails with a safe `SyncSourceError` where appropriate.
- The bridge owns source-specific cursor/checkpoint interpretation and full versus
  incremental strategy. The sync engine owns durable queue progress, budgets,
  retries and protected output. Queue discovered identities before advancing
  discovery; successful export state must follow the output receipt.
- [`JiraSyncSource`](../src/connectors/jira/sync-source.ts) uses immutable-ID
  discovery/detail reads and retries incomplete comments/relationships rather
  than publishing a partial replacement as current. Its initial/periodic full
  reads compensate for timestamp coverage limits.
- [`FixtureSyncSource`](../src/sync/fixture-source.ts) deliberately pages through
  a small in-memory dataset to find one identity. This is a demonstration, not
  a recommendation to rescan a remote collection for every ticket.

Do not substitute the convenience `listTickets` operation for a durable queue
when failed detail work would be lost on cursor advancement. Define and test a
new provider's nested-gap policy explicitly; do not silently turn unsupported
capabilities into endlessly retrying failures or success-with-zero-items.
A new live provider also needs deliberate config validation and CLI wiring:
`SourceConfig` currently allows only Jira and Storyboard. There is no dynamic
adapter registry or automatic third-party package loading.

## Use the shared export path

After a build, save this optional no-I/O example as `adapter-demo.mjs` in the
repository root and run `node adapter-demo.mjs`. Remove it when finished.

```js
import { FixtureConnector } from './dist/connectors/fixture.js';
import { readScopeSnapshot } from './dist/connectors/read.js';
import { renderNormalizedBundle } from './dist/export/normalized.js';
import { validateBundle } from './dist/export/okf.js';

const connector = new FixtureConnector({ acceptanceCriteriaField: 'criteria_v1' });
const snapshot = await readScopeSnapshot(connector, 'demo', { pageSize: 1 });
if (snapshot.state !== 'complete') throw new Error('Ticket listing is incomplete.');
// Nested missing/partial states remain visible in the generated concepts.
// A durable source bridge may require stricter coverage before publishing.
const bundle = renderNormalizedBundle(snapshot.items, {
  snapshotAt: '2026-10-08T14:00:00Z',
});
const validation = validateBundle(bundle.files, { profile: true });
if (!validation.valid || validation.diagnostics.length) {
  throw new Error('The generated bundle failed validation.');
}
console.log(`Rendered ${bundle.tickets.length} tickets in memory.`);
```

Run `npm run build` first. The example renders and validates only; it neither
writes a knowledge repository nor calls a remote service. A real caller chooses
an authorized output location and stable snapshot time. Use
`exportNormalizedSnapshot` with validated configuration for recoverable local
writes, or the bounded sync engine for durable retrieval. Do not bypass the
protected writer, overwrite human notes, infer deletion from omitted records,
or automatically commit/push the generated knowledge.

The shared exporter provides immutable identity-derived paths, separate comment
concepts, evidence and source links, explicit coverage, deterministic bytes,
relationship resolution and portable relative Markdown navigation. Its bundle
can contain supporting non-Markdown records; consumers should not assume every
entry is a concept. Preserve the complete bundle when moving it. Keep credentials,
private runtime state and request diagnostics out of generated knowledge.

## Register a provider fixture, not provider-specific core assertions

`ConnectorConformanceFixture` in `tests/connector-conformance.ts` supplies the
provider-specific inputs: a fresh adapter factory, scope IDs, expected capability
states, accepted/rejected synthetic authentication, ticket/comment IDs, an unknown
relationship, supported change checkpoints and coverage/error scenarios.
The helper imports no Jira or Storyboard implementation.

Put an injected transport or in-memory source in
`tests/adapter-conformance-fixtures.ts`, then register it in
`tests/adapter-conformance.test.ts`:

```ts
connectorConformance(yourSyntheticFixture);
```

The baseline fixture needs multiple tickets in one selected scope, a populated
ticket and a known-empty ticket. Include multiple comments where supported and
an unfamiliar relationship pointing to a supplied local ticket. Factory variants
must rename keys without changing IDs and reproduce the same IDs/keys in a second
source instance. Unsupported optional families must return explicit gaps; the
whole suite already runs in that configuration. Scope counts and ticket counts,
auth modes and change support come from the fixture, not hardcoded assumptions.

Coverage scenarios create the actual adapter with altered source inputs/responses:
partial data, first-page denial, service errors, missing nested collections and
later-page failure where applicable. They use the same consumer and exporter.
Do not make a wrapper silently repair bad adapter output or alter the assertions
per provider. Keep test clocks, IDs and values deterministic, and include no real
people, secrets, tenants, files, credentials or platform calls.

The shared suite covers capabilities/authentication, independent pagination,
identity and rename isolation, unknown relationships, comment provenance,
known-empty versus gap/partial coverage, generic export/link validation,
deterministic bytes, supported change modes, foreign cursors and cancellation.
Keep provider-specific tests for rich-text mapping, permission ambiguities,
rate-limit budgets, cursor freshness, source binding, moving listings, transport
redaction and durable checkpoint/recovery behavior. Conformance is a common
minimum, not a substitute for these tests or a live rollout review.

## Compatibility and future-provider checklist

The package is private and unreleased; the interfaces are repository-level
TypeScript contracts, not a promised stable binary/plugin API. Even so, changes
to persisted or exported representations need explicit compatibility handling:

- Keep connector/instance/immutable-ID semantics stable. A new identity scheme
  requires an explicit migration plan; changing a display key is not a migration.
- Put safe provider-specific additions in vendor metadata or deliberately named
  extensions. Update validation/fixtures when normalized core semantics change.
  Unknown relationship types and vendor keys must remain consumable.
- Change the normalization identifier when canonical hashing semantics change;
  do not silently redefine `canonical-json-v1` or reuse old evidence hashes.
- Version private checkpoint formats and bind them to configuration. Reject or
  explicitly migrate incompatible checkpoints; never reset them into empty success.
- Coordinate config/state schema migrations and the pinned
  [OKF producer profile](okf-profile.md) separately. Do not treat an upstream
  specification change as an automatic local upgrade.

Before proposing another provider, verify this checklist:

- [ ] Define stable tenant/entity identity and mutable display keys.
- [ ] Document read scope, permissions, auth hosting and secret-handling boundary.
- [ ] Declare each capability and its limits, including change completeness.
- [ ] Normalize configured fields, rich text, comments, attachments and evidence.
- [ ] Preserve unknown relationship types and unresolved/cross-source targets.
- [ ] Bound pagination/retries and reject invalid cursors; test cancellation.
- [ ] Demonstrate empty, partial, unsupported, inaccessible and unavailable results.
- [ ] Run the unchanged shared suite through the actual adapter on synthetic inputs.
- [ ] Add provider-specific transport, normalization and failure/recovery tests.
- [ ] Use the existing core export/validation/protected-writer path.
- [ ] Design any `SyncSource` bridge, configuration and CLI changes explicitly.
- [ ] Review versioning/migrations and run `npm run check` from a clean checkout.
- [ ] List remaining app/service/consent/live-smoke gates without claiming release readiness.
