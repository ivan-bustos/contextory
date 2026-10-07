# Architecture and CLI contract

`src/cli` handles arguments/presentation; `src/core` holds vendor-neutral contracts;
`src/connectors` adapts source APIs; `src/export` handles the OKF profile reference
projection. Future `src/state` owns durable checkpoints/recovery, `src/analysis`
opt-in AI and `src/review` fixed-snapshot code review. The last three currently
contain no product implementation. Core must not import vendor API types or AI.

The current CLI contract is `contextory [--help | --version]`, with aliases `-h`
and `-v`. No arguments shows help. Successful requests exit 0; unsupported commands
or argument combinations exit 2 with a generic error that does not echo tokens.
Only one option is accepted. `init`, `sync`, `status`, `pause`, `resume` and `review`
remain proposals until their tickets define contracts. Help/version do not read
credentials or runtime state and do not access the network or change Git.

The local package name/command is provisional `contextory`, version 0.0.0, private.
Registry availability and future publication are separate decisions. `npm exec
--package <local-tarball> -- contextory --help` is the supported packaging smoke
path (equivalent to npx local package execution), not package publication.
