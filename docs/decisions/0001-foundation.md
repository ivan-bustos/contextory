# ADR 0001: Foundation and first-release boundaries

Status: PROPOSED; owner acceptance pending. Tracks #2; does not claim package availability or authorize publication.

## Runtime and platform (#4, #6, #17)

Propose TypeScript compiled to ESM JavaScript, Node.js 24 or later supported LTS,
with Linux, macOS and Windows CI. Alternatives: plain JavaScript (less static
contract checking), Python (different distribution path), or Bun/Deno (additional
runtime requirements for intended npx delivery). TypeScript supports connector
contracts and npm distribution while keeping source export independent of AI.
Node 24 is the proposed minimum, not a claim about a previous owner decision.

## Package and command identity (#4, #17)

Propose provisional local package and executable `contextory`, version 0.0.0,
private until a separate release/publication decision. Alternatives: a scoped npm
package or a different executable if registry/brand checks require it. No registry
availability or ownership is asserted. Initially only `--help` and `--version`
are implemented; init/sync/status/pause/review names remain proposals until their
individual command contracts are accepted. Local tarball execution is not public
package publication.

## Local state, migrations and recovery (#6, #11, #12, #14)

Propose versioned JSON records under `.contextory/state/`, ignored by Git and
excluded from npm packages. Alternatives: SQLite (transactions at higher initial
complexity) or a remote database (unnecessary service/credential coupling).
Small single-writer initial workloads favor inspectable local records. A writer
lock, temp-file + atomic rename, durable checkpoint boundary, last-good backup,
and explicit schema version are requirements for #11, not implemented by this ADR.
Migration must back up first, validate the result, refuse newer schemas, and never
silently reset corrupted state or discard human decisions. Rebuildable cache and
irrecoverable human decisions must be distinguished. A future SQLite migration
requires its own reviewed decision if scale proves JSON insufficient.

## Portable knowledge and output boundaries (#3, #6, #12, #13)

Propose `knowledge/contextory/` as an explicit-confirmed default output directory,
configurable to a code repository or a standalone knowledge repository. Never use
the repository root implicitly or overwrite unrelated files. Runtime state,
authentication material, HTTP headers and tokens never belong in portable output.
Raw source content may itself be confidential; source scope/export permissions and
redaction need explicit configuration. Keep human notes outside generated regions
and preserve source evidence and human decisions in portable knowledge.

Code repository example:

    application/
      src/
      contextory.config.json
      knowledge/contextory/index.md
      .contextory/state/       # local, ignored

Standalone example:

    requirements/
      contextory.config.json
      knowledge/contextory/index.md
      .contextory/state/       # local, ignored

The CLI must never automatically commit, push, change Git remotes, publish a
package or send source data to an AI service. Developers control Git operations.
This product rule is distinct from an owner's request to implement this repository.

## Acceptance criteria fields and attachments (#6, #9)

Propose explicit per-source field-ID mapping for acceptance criteria; no guessing
from display names. Missing/unconfigured/inaccessible and present-but-empty values
must be distinct. Preserve unmapped source metadata subject to secrets exclusions;
report unsupported content with source identity and reason, never silently drop it.
Alternatives: convention-based discovery (ambiguous) or hard-coded Jira field IDs
(not portable across instances).

Propose attachment metadata and source links only (ID, filename, media type,
size when available, source URL); no automatic download, binary indexing or remote
execution. Alternatives: links only (less useful provenance), download (privacy,
size, authentication and retention policy required). Unsupported formats or missing
metadata receive explicit diagnostics; an attachment link is not extracted text.

## MVP boundaries (#7–#27)

Jira Cloud is the first real adapter. The normalized core is vendor-independent.
The initial release is dependable export with configurable output, complete and
resumable source retrieval, preserved human notes and incremental reconciliation.
AI is not required. Jira authentication (#7), AI provider/privacy/cost policy (#18),
a real second adapter (#27), automated topic moves, merge-blocking policies and
npm publication remain undecided or out of the first release. No auth mechanism,
AI vendor or database is represented as previously accepted.

## Acceptance record

Owner: repository owner. Acceptance: pending. Do not close #2 or treat dependent
#4/#5 decisions as settled until an explicit owner response is recorded here.
