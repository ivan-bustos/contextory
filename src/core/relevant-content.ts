import { canonicalJson, contentHash } from './evidence.js';
import type { Collection, NormalizedTicket, SourceComment } from './model.js';
import { assertNormalizedTicket } from './validation.js';

const compare = (left: unknown, right: unknown): number => {
  const a = canonicalJson(left); const b = canonicalJson(right);
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Collection order is not content, but coverage and diagnostics are content. */
function collection<T, U>(input: Collection<T>, project: (item: T) => U): unknown {
  return 'items' in input ? { ...input, items: input.items.map(project).sort(compare) } : input;
}
function comment(input: SourceComment): unknown {
  const { evidence: _evidence, updatedAt: _updatedAt, vendorMetadata, ...relevant } = input;
  // Jira's edited flag is derived only from timestamps, not a body comparison.
  const { edited: _edited, ...metadata } = vendorMetadata;
  return { ...relevant, sourceUrls: [...input.sourceUrls].sort(compare), vendorMetadata: metadata };
}

/**
 * Hash the source facts we publish, independent of retrieval/updated timestamps,
 * evidence hashes, rendered relationship resolution and the current inventory.
 * Keep the previous published snapshot when this matches; fresh provenance alone
 * is not a reason to rewrite generated content. Evidence on a changed snapshot
 * remains intact and is never replaced with this decision hash.
 */
export function normalizedRelevantContentHash(ticket: NormalizedTicket): string {
  assertNormalizedTicket(ticket);
  const { evidence: _evidence, updatedAt: _updatedAt, comments, relationships, attachments, ...relevant } = ticket;
  return contentHash({
    policy: 'normalized-relevant-content-v1', ...relevant,
    sourceUrls: [...ticket.sourceUrls].sort(compare),
    comments: collection(comments, comment),
    relationships: collection(relationships, item => ({ ...item, sourceUrls: [...item.sourceUrls].sort(compare) })),
    attachments: collection(attachments, item => ({ ...item, sourceUrls: [...item.sourceUrls].sort(compare) })),
  }).value;
}
