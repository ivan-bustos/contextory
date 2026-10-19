# Jira normalization and rich text (issue #9)

`src/connectors/jira/normalize.ts` maps individual Jira Cloud REST v3 snapshots to
Contextory's vendor-neutral records. `rich-text.ts` converts text and Atlassian
Document Format (ADF). Both are pure, synchronous transformations: no network,
filesystem, authentication, attachment download, AI call, or source write.
They are used by the read-only retrieval adapter in issue #8. Typed Jira
relationship mapping is implemented in #10; see [relationships](relationships.md).
This module does not infer links from prose.

## API and identity

```ts
normalizeJiraIssue(raw: unknown, options: JiraNormalizationOptions): NormalizedTicket
normalizeJiraComment(raw: unknown, options: JiraCommentNormalizationOptions): SourceComment
normalizeJiraTimestamp(raw: unknown): Field<string>
normalizeJiraRichText(raw: unknown, options?: JiraRichTextOptions): Field<TextContent>
```

Required normalization options:

- `instance`: the exact stable Jira `cloudId`, supplied explicitly by the caller.
  It is preserved without case changes or trimming; leading/trailing whitespace
  and control characters are rejected. It must not be derived from a project or
  mutable hostname. This pure boundary cannot verify that the caller supplied the
  correct cloudId.
- `siteUrl`: a credential-free HTTPS site origin, optionally ending in `/`, with
  no path, query, or fragment. It is independent of the authenticated gateway's API URL.
- `observedAt`: an ISO datetime with explicit `Z` or colon-separated offset.
- `acceptanceCriteriaField`, optional: an explicit `customfield_<digits>` ID.

Comment options additionally require `ticket: SourceIdentity` from this
`jira-cloud` instance. `displayKey` is accepted for caller convenience but is not
used to identify or construct links to the issue.

The connector identity is exactly `jira-cloud`; immutable issue IDs are distinct
from mutable display keys. A comment's immutable ID is scoped to its parent
issue, including in its evidence subject. The pure boundary accepts nonempty
source ID strings and lossless nonnegative safe-integer IDs (needed by some
attachment representations). It rejects controls, dot segments and malformed
Unicode. The network adapter further restricts actual Jira issue/comment IDs to
numeric strings. No identity is guessed from a key, URL or title.

Issue source links use the documented REST endpoint
`/rest/api/3/issue/<immutable issue ID>`. Comment source links use
`/rest/api/3/issue/<immutable issue ID>/comment/<comment ID>`. These links resolve
source JSON and may require Jira access; they do not claim to be human-facing
browse routes. Links use the validated site origin; raw response `self` URLs and
mutable issue keys do not control them.
Required malformed identity/configuration/payload shapes throw generic errors
that do not echo raw responses. Optional malformed fields remain explicit gaps.

## Field semantics

- Descriptions, mapped acceptance criteria and comment bodies accept plain
  strings, explicit `null`, or ADF v1. A string stays `format: plain`; it is never
  interpreted as Markdown or executable HTML. `null` means known-empty text,
  consistent with Jira's unset text values and the existing fixture contract.
- An absent field is `missing`; `''` and an empty ADF document are `available`
  known-empty values. An unsupported nontext value or ADF root is `unsupported`.
  Partly convertible ADF is `partial`, with diagnostics and a visible marker.
- Acceptance criteria are `unconfigured` when no field ID was supplied. A mapped
  but absent field is `missing`. No display-name matching, description heading
  extraction, or arbitrary custom-field guessing occurs. The configured field
  ID is retained in `vendorMetadata.acceptanceCriteriaField`.
- Missing optional fields do not imply `inaccessible`: a JSON snapshot cannot
  establish why a field was absent. Retrieval permission failures belong to the
  adapter's explicit inaccessible/unavailable states.
- Source status retains its ID and label. Jira category keys `new`,
  `indeterminate`, and `done` map to planned, active, and done; unfamiliar or
  absent categories map to unknown. The original category's selected metadata is
  retained. Done never implies correctness, review, approval, or verification.
- Jira timestamps such as `2026-10-07T11:15:00.000+0000` gain the required offset
  colon. The source offset and fractional precision are otherwise preserved.
  Invalid calendar dates and zone-free timestamps are unsupported, not repaired
  or replaced by the observation time.

## Comments, edits, deletions and evidence

Comments retain body, source account ID/display name, creation/update timestamps,
source link and scoped evidence. Missing display names with a valid account ID
are partial author values. No account ID is invented from a display name.
Allowlisted metadata includes the update author's ID/name and an author's active
flag. An inactive author is not a deleted comment.

When both timestamps are available, `vendorMetadata.edited` compares their
instants. Missing timestamps do not produce a fabricated edited/unedited claim.
The source version is the normalized update timestamp, not a claimed opaque Jira
revision counter. If that timestamp is unavailable its field state is preserved.
Each normalized base record has a canonical-JSON SHA-256 hash. Re-observation
alone leaves that hash unchanged; changed text, fields or source timestamps
change the snapshot. Observation time is recorded outside the content hash.

The REST comment list returns visible extant comments and is permission-filtered.
It does not provide a deletion history. Missing list entries, missing bodies,
permission failures, arbitrary `deleted` properties and inactive authors never
become deletion tombstones here. A deleted comment requires a separately
supported, explicit source change event. Preserving older evidence snapshots and
reconciling deletions remain responsibilities of later state/change work.

Embedded comment pages in issue responses are ignored even when empty or marked
complete. Issues expose comments and relationships as `not-requested`; the
adapter/consumer retrieves those independently. Hydration does not silently
rewrite the evidence for the original base snapshot.

## Attachments and safe metadata

Attachments are metadata and links only. Normalized records retain immutable ID,
filename, MIME type and nonnegative safe-integer byte size. Optional creation time
is retained when valid. Canonical metadata/content endpoint links are constructed
from the validated site and ID. Raw download, thumbnail, redirected or signed
URLs, attachment bytes and arbitrary response properties are not copied or
fetched.

An explicitly empty attachment array is complete and empty. Absent/null/invalid
collections are unavailable. Malformed or duplicate attachment records are
omitted with partial collection diagnostics; malformed optional attachment fields
stay explicit unsupported/missing values.

Vendor metadata uses an allowlist: selected project and issue-type ID/name/key,
issue-type subtask flag, source status category, configured criteria field ID,
and the comment/attachment properties described above. It excludes raw response
headers, cookies, credentials, arbitrary properties/custom fields, email
addresses, avatar URLs, user profile payloads and transport URLs. This is not a
redaction engine for secrets someone intentionally wrote in a title or body;
source-content export/redaction policy remains a separate concern.

## Rich-text conversion

Supported structure includes paragraphs, headings, hard breaks, nested bullet
and ordered lists (including starting order), blockquotes, rules, fenced code,
strong/emphasis/strike/inline code, HTTP(S) links, tables, mentions, emoji, status
labels, dates, panels and expanded sections. Unicode is preserved. Code fences
are chosen longer than any backtick run in their content. Ordinary text is
escaped so source text cannot inject Markdown links/images or HTML.

Tables preserve cell order and header rows. A table with no source header gets
an empty structural Markdown header, so its first data row stays data. Multiline
cells use readable ` / ` separators. Merged cells and irregular rows are visibly
partial, rather than claiming lossless table geometry. Sparse tables that would
multiply into excessive padding fall back to labeled rows with a diagnostic.

Unknown nodes keep readable descendant content alongside an omission marker;
unknown marks trigger partial diagnostics. Media becomes a visible placeholder
(and alt text when present); it is never downloaded, decoded or treated as an
attachment payload. Rich metadata beyond supported semantics, including
presentation-only attributes, is not a pixel-perfect representation.

Only absolute HTTP(S) links without userinfo are emitted. Relative, protocol-
relative, unsafe-scheme, control-character and credential-bearing URLs are
omitted with diagnostics. Common token/signature query parameters and token
fragments are rejected, including AWS/Google signed URLs. Safe links preserve
ordinary query parameters and encode Markdown delimiters. Arbitrary secret
values cannot be identified solely from their spelling; this is a link safety
filter, not universal content redaction.

Conversion bounds are 64 levels, 10,000 nodes, 64 marks per text node, and 200,000
UTF-16 text characters; callers may lower the depth/node/character limits but
cannot disable or increase them. Cycles, malformed nodes, unsupported content,
lossy conversion and exceeded bounds produce partial fields with stable
diagnostic codes. Truncation avoids splitting surrogate pairs. The visible
partial marker is appended after the bounded text, so output can exceed the
character limit by the fixed marker length. Truncated Markdown is an excerpt and
may end inside a formatting construct; callers must preserve its partial state.

## Verification and official references

All committed inputs are synthetic. `fixtures/jira/issue.json` and `comment.json`
cover typical v3 snapshots; `description.md` is a byte-exact conversion golden.
`tests/jira-normalization.test.ts` also checks malformed data, missing/empty/
unsupported distinctions, stable identity, timestamps, edits/deletion ambiguity,
metadata exclusion, safe links, Markdown parse structure, resource bounds and
independent evidence. Run `npm run typecheck` and the repository's test/check
commands. No real tenant, token, credential or downloaded attachment is needed.

Official Atlassian references checked on 2026-10-08:

- [REST v3 representation and timestamps](https://developer.atlassian.com/cloud/jira/platform/rest/v3/)
- [ADF document structure](https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/)
- [ADF ordered lists](https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/orderedList/)
- [ADF code blocks](https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/codeBlock/)
- [ADF tables](https://developer.atlassian.com/cloud/jira/platform/apis/document/nodes/table/)
- [ADF link marks](https://developer.atlassian.com/cloud/jira/platform/apis/document/marks/link/)
- [Issue retrieval endpoint](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get)
- [Issue comments, timestamps and visibility rules](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/)
- [Attachment metadata/content endpoints](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments/)
