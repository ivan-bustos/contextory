# Phase 1 acceptance evidence

This matrix maps implementation acceptance criteria to deterministic evidence.
Read the tests themselves for exact assertions and the CI run for the candidate
commit for execution results. Mocked/synthetic source access is not live Jira
integration evidence. The first live-release checklist remains in
[first export](first-export.md).

| Ticket | Acceptance evidence | Boundary / unrun evidence |
| --- | --- | --- |
| #2 runtime, state and product boundaries | `docs/decisions/0001-foundation.md`; Node 24 package engines and three-OS CI | Package identity is private/provisional; publication separate |
| #3 pinned OKF profile | `tests/okf.test.ts`; valid/invalid/consumer golden fixtures; `docs/okf-profile.md` | Pinned profile, no assertion about every external OKF consumer |
| #4 CLI/package foundation | `tests/cli.test.ts`; `scripts/pack-smoke.mjs`; lint, typecheck and aggregate check | Local tarball/npx-compatible execution only |
| #5 source-neutral contract | `tests/connector.test.ts`: pagination, gaps, immutable identities, comments, relationships, evidence, cancellation | Synthetic second-source conformance, no second live product integration |
| #6 validated init/output scope | `tests/config.test.ts` and `tests/cli.test.ts`: exact JQL, custom paths, both output modes, strict limits, redaction, no-clobber paths | Credential references are labels, not stored credentials |
| #7 secure Jira authentication | `tests/jira-token-credential.test.ts`, `tests/jira-token-session.test.ts` and CLI tests: simulated environment/reference/source path, site binding, rejected credentials, redaction, bounded I/O | Real-account scoped-token and export/resume acceptance remains unverified |
| #8 Jira discovery/retrieval | `tests/jira-discovery.test.ts`, `tests/jira-transport.test.ts`: all pages, equal/repeated tokens, limits, failures, rate limits, cancellation, per-issue retry | Jira API fixtures and injected transport; no live site smoke |
| #9 Jira normalization | `tests/jira-normalization.test.ts`: rich text, mapped criteria, field states, comments, status, attachment links, provenance, safe metadata | Custom fields require explicit IDs; no attachment binaries |
| #10 relationships/stable paths | `tests/jira-relationships.test.ts`, `tests/normalized-export.test.ts`: parent/epic/subtask/edges, direction, unknown targets, key/project moves | No inference that an unavailable linked target was deleted |
| #11 durable state | `tests/state.test.ts`: discovery before processing, real process death, locks, interrupted checkpoints, migration/last-good/corruption handling, disk errors | Single-writer local JSON; Windows power-loss guarantees depend on filesystem flush support |
| #12 protected output | `tests/output.test.ts`, `tests/export-snapshot.test.ts`: transaction fault boundaries, notes/managed-edit preservation, path collisions, credential screening | Per-file atomic replacement with resumable journal, not whole-directory atomic swap |
| #13 portable export | `tests/normalized-export.test.ts`, `tests/export-snapshot.test.ts`: complete golden bundle, evidence/coverage, comments, indexes, relative links, idempotence | Historical absent files are retained; explicit reconciliation governs diagnostics |
| #14 bounded sync | `tests/sync*.test.ts`: bounded work, failures, retries, interruption/restart, progress; `docs/sync.md` | CLI fixture works offline; Jira CLI wired with local token setup, live acceptance unverified |
| #15 incremental changes | `tests/jira-incremental*.test.ts`: overlap/checkpoints, relevant-content hashes and independent content changes; `docs/incremental-sync.md` | Official API documentation plus synthetic responses. No proven comment/link timestamp guarantee; bounded full reads compensate |
| #16 reconciliation | `tests/reconciliation*.test.ts`: complete/partial scans, missing/drift candidates, retention and stable reappearance; `docs/reconciliation.md` | No automatic deletion/tombstone cleanup; permission loss vs deletion may remain ambiguous |
| #17 dependable-export gate | `tests/phase-one-e2e.test.ts`, `tests/phase-one-scenarios.test.ts`, `tests/phase-one-jira.test.ts`; package smoke executes init/sync/resume/status from the packed artifact; this matrix and onboarding guide | Deterministic local preview verified separately from first live release. Opt-in Jira scenario explicitly unrun |

## Safety and reproducibility

- Deterministic tests use synthetic fixtures and simulated API-token material only.
  No Jira or AI service is required for CI.
- The packaged executable is exercised in a clean temporary working directory,
  using the locally packed archive rather than a global install.
- End-to-end CLI tests deny network and child-process creation and verify Git
  metadata stays unchanged. Users control commits/pushes; implementation work
  on this repository is a separate owner-authorized operation.
- Package contents use an allowlist and exclude private runtime/config/cache,
  fixtures, tests and credentials. Secret-shaped source inputs and unsafe links
  fail closed in the output layer; arbitrary confidential prose still requires
  the user's source-sharing judgment.
- Inspect the exact-commit CI results, not a previous green run. Checks that
  were skipped or require real setup must be disclosed rather than marked pass.
