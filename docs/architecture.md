# Architecture and CLI contract

`src/cli` handles arguments/presentation; `src/core` holds vendor-neutral contracts;
`src/connectors` adapts source APIs; `src/export` handles the OKF profile reference
projection. Future `src/state` owns durable checkpoints/recovery, `src/analysis`
opt-in AI and `src/review` fixed-snapshot code review. The last three currently
contain no product implementation. Core must not import vendor API types or AI.

The CLI supports help/version and validated noninteractive initialization plus
configuration inspection. See [the configuration contract](configuration.md) for
exact flags, schema, safety checks and redaction. Help/version do not read
credentials or runtime state, access the network, or change Git. Configuration
commands are local-only. Sync, status, pause, resume and review remain later work.

`src/config` owns versioned, credential-free configuration and no-clobber init.
`src/connectors/jira` owns pure rich-text/record normalization and source-specific
paged retrieval with a bounded injected transport. No production authentication
or live transport is wired into the CLI. Jira relationship mapping, durable work
queues and incremental reconciliation are intentionally separate future tickets.

The local package name/command is provisional `contextory`, version 0.0.0, private.
Registry availability and future publication are separate decisions. `npm exec
--package <local-tarball> -- contextory --help` is the supported packaging smoke
path (equivalent to npx local package execution), not package publication.
