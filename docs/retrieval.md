# Local retrieval and exact versioned evidence

Contextory can search exported knowledge without Jira credentials, an AI provider,
embeddings, a database service or network access. Retrieval finds candidates; it
never verifies a claim, resolves a conflict, or makes a newer comment authoritative.
The first live Jira release and AI privacy/model/budget policy remain separate gates.

## CLI

After a fixture sync (or a library normalized-snapshot export):

```sh
contextory retrieve --pack knowledge/contextory/generated --query 'source links' --json
contextory retrieve --pack knowledge/contextory/generated --query 'original comment' --include-history --limit 10 --json
contextory evidence --pack knowledge/contextory/generated --passage PASSAGE_SHA256 --json
```

Use the exact `reference.passageId` returned by retrieval as `PASSAGE_SHA256`.
`evidence` resolves that immutable passage or reports `missing`; it never replaces
it with the latest text. Its JSON includes the full citation reference. The library
`resolveEvidence(index, reference)` additionally validates every supplied digest,
path and byte span, rejecting malformed or inconsistent citations.

No config, credential reference, private `.contextory` cache, Git history or source
service is read. The explicit pack directory is the only input. Commands do not
write an index, modify the pack, change human notes or follow source URLs.
Exit 0 means successful retrieval/resolution, 3 means visible evidence gaps or a
missing exact citation, and 2 means invalid arguments or unsafe/incompatible input.
No lexical matches is a successful empty result, not proof that no requirement exists.

## Portable archive and membership

New normalized exports add a versioned `contextory-pack.json` manifest and
content-addressed JSON records under `evidence/`. The manifest identifies current
Markdown membership and hashes; a deterministic snapshot ID identifies that
inventory. Archive records preserve the exact validated exported UTF-8 Markdown
bytes in base64, the original concept path and their own SHA-256 digest. The
existing recoverable output transaction writes these alongside the concept, and
retains earlier archive records when later exports change or omit a concept.
Thus a deleted/edited comment or changed requirement cannot silently mutate a
citation returned by this retrieval implementation.

Copy the entire generated pack, including its manifest and evidence directory,
to another machine. Rebuilding the in-memory index from it returns the same
passage identities without private runtime state. Treat the archive with the same
confidentiality as source exports: older text remains available even after a
source edit or loss of remote access. Sharing or deleting it is a separate deliberate
action. No automatic retention pruning is performed.

Older packs without this manifest must be exported with the new version before
retrieval. History that was overwritten before archival existed cannot be
reconstructed. Retained legacy concept files outside the manifest do not establish
current membership and are never silently promoted to current evidence.

## Exact citations, honest provenance

A citation identifies the original concept path, archived document digest, exact
UTF-8 byte span (end-exclusive), passage digest and passage ID. Passage IDs are
SHA-256 over that tuple. They remain stable across index rebuilds and repeated
exports. Source identity includes connector, source instance and immutable ID;
mutable display keys cannot collide across sources. Comments also retain the
original comment ID and evidence subject.

Exporter-owned UTF-8 section spans preserve source headings, tables and fenced
blocks without confusing a source heading with exporter navigation. A compatible
archive without those boundaries indexes its complete exported body and reports
`sectionBoundaries: "unknown"` instead of silently omitting text.

Results carry source URLs, the source's version field and normalized-content hash,
export generator/version metadata, field states, retrieval coverage, relationships,
project/release context and pack snapshot ID. Unknown context is represented as
`null`, not guessed. A source normalized-content hash is distinct from both the
archived-file digest and the passage digest. The archived passage is exact exported
Markdown; it is not a claim to preserve raw Jira JSON/ADF or its original formatting.
Plain source text may have been escaped by the export projection.

Digests detect accidental alteration relative to the pack; they do not authenticate
the remote source or a person. A consistently modified self-contained pack is not
cryptographic proof of source truth. Source/export metadata are claims carried
from the validated local input, not independently verified facts.

## Current, historical, stale and missing

- `current` / `current-snapshot`: the validated archived document matches declared
  current local membership. This does not mean current with Jira.
- `historical` / `stale-version`: the pack declares a different current version
  at the same immutable concept path; exact old evidence remains inspectable.
- `historical` / `historical-scope-unknown`: no current membership is declared for
  that identity. Deletion, permission loss, partial retrieval and scope changes
  cannot be distinguished from this absence alone.
- Missing or corrupt archive evidence is an explicit gap. A requested old passage
  remains `missing`; the loader never substitutes a mutable concept file.

Remote freshness and permissions are always `unknown`. The pack does not contain
an authoritative remote permission or reconciliation receipt. Local membership is
not an access-control system. Scope filters narrow local search only; possession
of an archive can outlast permission to fetch the original source. Field/collection
states such as partial, inaccessible and unsupported are retained in every result.

## Ranking, graph navigation and bounds

Lexical matching uses Unicode letter/number tokens, normalized with NFKC and
lowercased. Each distinct exact query token contributes 100 points. No semantic
similarity, stemming, model confidence or newer-version bonus is invented. Ties
sort by passage ID, so repeated queries are deterministic.

An optional immutable seed adds bounded undirected navigation of the preserved
source relationships and comment-to-ticket links. Original relation kinds,
directions, coverage and unresolved/inaccessible targets remain in result metadata;
undirected navigation is a search aid, not a rewrite of those relationships.
Only validated current local documents contribute graph edges. Unresolved external
links are never fetched or turned into new identities.

```sh
contextory retrieve --pack knowledge/contextory/generated --from-connector jira-cloud --from-instance CLOUD_ID --from-id 10001 --max-depth 2 --max-visited 100 --json
```

A graph candidate receives `10 - graphDistance` extra points. A query and a seed
may be combined: matches are the union of lexical candidates and the bounded local
neighborhood. Use `--connector`, `--instance` and `--project` (immutable project ID)
to filter returned results. Unknown project context does not match a project filter.
In particular, comments without recorded project context are excluded, rather than
inheriting a possibly changed project from their current parent. These filters do
not assert remote scope or permission.
History is excluded unless `--include-history` is supplied.

Limits are explicit: 1–64 lexical terms, at most 2048 query characters, 1–1000
returned passages (default 20), compact-JSON match payloads of at most 8 MiB by
default (`--max-result-bytes`, 1 KiB–32 MiB), graph depth 0–3 (default 1), and 1–1000 visited
concepts (default 100). The in-memory index accepts at most 100,000 passages,
64 KiB per passage by default (library maximum 1 MiB); oversized input fails
rather than silently accepting a partial index. The pack loader independently
bounds file count, depth, per-file bytes and total bytes and rejects symbolic or
hard links, path collisions and changing files. Returned truncation flags distinguish
candidate limits from a fully exhausted result set. `resultByteLimitReached` and
`matchBytes` expose the compact-JSON match-array budget; an oversized first match
returns no matches with explicit truncation, never an apparent fully searched
empty result. The compact provenance/diagnostic envelope is additional. Immutable
provenance is shared once per document inside the derived index, preventing
paragraph-count times metadata-size memory amplification. This implementation targets
bounded local packs, not unlimited enterprise archives.

## Library

```ts
const pack = loadPortablePack('/absolute/path/generated');
const index = buildEvidenceIndex(pack);
const results = retrieveEvidence(index, { text: 'retention policy', includeHistory: true, limit: 20 });
const exact = resolveEvidence(index, results.matches[0].reference);
```

The derived index is disposable and rebuilt from the portable archive. It is not
an alternate historical store. Consumers should save the entire citation reference
with a human decision and retain the corresponding portable evidence records.
Human conflict decisions and fixed code-review input handling are later work;
this feature does not claim completion of those workflows.
