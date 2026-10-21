import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { canonicalJson, contentHash, isTimestamp } from '../core/evidence.js';
import { sourceIdentityKey } from '../core/model.js';
import { safeTicketKey, withTicketContext } from '../core/ticket-diagnostic.js';
import type { Collection, Evidence, Field, NormalizedTicket, SourceComment, SourceIdentity, SourceUrl, TextContent } from '../core/model.js';
import { assertNormalizedTicket } from '../core/validation.js';
import { createRelationshipResolver } from '../core/relationships.js';
import type { RelationshipInventoryEntry } from '../core/relationships.js';
import { conceptPath, exportConcept, OKF_VERSION, parseConcept, serializeConcept, validateBundle } from './okf.js';
import type { KnowledgeBundle, RecordKind } from './okf.js';
import { assertSafeOutputContent, OutputError } from '../output/policy.js';
import type { OutputContentRegion, OutputSafetyField } from '../output/policy.js';
import { addPortableArchive } from '../retrieval/archive.js';
import { unified } from 'unified';
import remarkParse from 'remark-parse';

export interface NormalizedExportOptions {
  /** Stable snapshot timestamp only used when a source has no usable creation/update time. */
  readonly snapshotAt: string;
  readonly by?: string;
  /** Explicit external/inaccessible observations; these never create concepts. */
  readonly externalTargets?: readonly RelationshipInventoryEntry[];
}
export interface ExportedTicket {
  readonly identity: SourceIdentity;
  readonly sourceKey?: string;
  readonly contentHash: string;
  readonly outputPath: string;
}
export interface NormalizedBundle {
  readonly files: KnowledgeBundle;
  readonly tickets: readonly ExportedTicket[];
}
const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
const hash = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');
const escape = (value: string): string => value.replace(/[\\`*_{}[\]()<>#!|]/g, '\\$&').replace(/[\r\n]+/g, ' ');
const value = <T>(field: Field<T>): T | undefined => 'value' in field ? field.value : undefined;
const sourceKey = (ticket: NormalizedTicket): string | undefined => { const key = value(ticket.displayKey); return key?.trim() ? key : undefined; };
const entries = <T>(collection: Collection<T>): readonly T[] => 'items' in collection ? collection.items : [];
const relativeLink = (from: string, to: string): string => posix.relative(posix.dirname(from), to);
const object = (input: unknown): input is Record<string, unknown> => typeof input === 'object' && input !== null && !Array.isArray(input);
const json = <T>(input: T): T => JSON.parse(canonicalJson(input)) as T;

/** Only known source-text fields can distinguish prose from literal code/metadata. */
function proseRanges(text: string, format: TextContent['format']): { ranges: Array<{ start: number; end: number }>; decoded: string } {
  type Node = { type?: string; value?: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: Node[] };
  const ranges: Array<{ start: number; end: number }> = [];
  const visit = (node: Node): void => {
    // Inline HTML separates tags from their text; do not classify that mixed
    // container as ordinary prose or guess which tags enclose a given match.
    if (node.children?.some(child => child.type === 'html')) return;
    const start = node.position?.start.offset; const end = node.position?.end.offset;
    if (node.type === 'text' && start !== undefined && end !== undefined) ranges.push({ start, end });
    for (const child of node.children ?? []) visit(child);
  };
  const tree = unified().use(remarkParse).parse(text) as Node;
  visit(tree);
  const readable = (node: Node): string => node.value ?? (node.children ?? []).map(readable).join(node.type === 'root' ? '\n' : '');
  // Plain source will be escaped on output, but still inspect Markdown-like
  // spellings conservatively for disguised headers and encoded credentials.
  return { ranges: format === 'plain' ? [{ start: 0, end: text.length }] : ranges, decoded: readable(tree) };
}

function explicitBasicHeader(text: string): boolean {
  return /\bAuthorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?\s*Basic\s+[A-Za-z0-9+\/_=-]{8,}/i.test(text);
}
function encodedBasicCredentials(token: string): boolean { return Buffer.from(token, 'base64').includes(0x3a); }
const ordinaryBasicWord = (token: string): boolean => /^[A-Za-z]+(?:-[A-Za-z]+)*$/.test(token);

function assertNoCredentials(input: unknown, sourceTexts: ReadonlyMap<string, TextContent['format']>, path: readonly string[] = []): void {
  if (typeof input === 'string') {
    const format = sourceTexts.get(JSON.stringify(path));
    const fail = (): never => { throw new OutputError('unsafe-content', 'Export input contains authentication material; no source values are displayed.', 'credential-shaped-text', 'generated-document'); };
    if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i.test(input) || explicitBasicHeader(input)) fail();
    let prose: ReturnType<typeof proseRanges> | undefined;
    for (const match of input.matchAll(/\b(Bearer|Basic)\s+([A-Za-z0-9+\/_=-]{8,})/gi)) {
      if (match[1]!.toLowerCase() !== 'basic' || format === undefined) fail();
      // Basic carries Base64 user:password, unlike opaque Bearer values. Keep a
      // permissive decoder (including URL-safe/padding variants) so malformed
      // encodings that still reveal a credential are never treated as prose.
      if (encodedBasicCredentials(match[2]!) || !ordinaryBasicWord(match[2]!)) fail();
      // Markdown escapes/entities can split a real Base64 token before its
      // encoded colon. Check the complete decoded token, not just a raw prefix.
      // Inline formatting must not disguise an explicit Authorization header.
      if (!prose) {
        prose = proseRanges(input, format!);
        if (explicitBasicHeader(prose.decoded)) fail();
        for (const semantic of prose.decoded.matchAll(/\bBasic\s+([A-Za-z0-9+\/_=-]{8,})/gi)) {
          if (encodedBasicCredentials(semantic[1]!) || !ordinaryBasicWord(semantic[1]!)) fail();
        }
      }
      if (!prose.ranges.some(range => match.index >= range.start && match.index + match[0].length <= range.end)) fail();
      // Only ordinary alphabetic/hyphenated prose words can get this exception;
      // mixed/numeric/padded tokens do not get a prose exemption.
      // A prose noun such as "Basic authentication" is not an auth payload.
      // Literal code, HTML, link destinations and arbitrary metadata never get
      // this exception, nor do key signatures or later output-policy checks.
    }
    return;
  }
  if (Array.isArray(input)) { for (const [index, child] of input.entries()) assertNoCredentials(child, sourceTexts, [...path, String(index)]); return; }
  if (!object(input)) return;
  for (const [key, child] of Object.entries(input)) {
    if (/^(?:password|passwd|client[_-]?secret|access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|cookie|set-cookie)$/i.test(key)) throw new OutputError('unsafe-content', 'Export input contains a credential field; no source values are displayed.', 'credential-shaped-text', 'generated-document');
    assertNoCredentials(child, sourceTexts, [...path, key]);
  }
}
function sourceLinks(urls: readonly SourceUrl[]): SourceUrl[] {
  const unique = new Map<string, SourceUrl>();
  for (const source of urls) {
    let parsed: URL;
    try { parsed = new URL(source.url); } catch { throw new OutputError('unsafe-content', 'Source provenance requires a safe HTTP(S) URL.', 'unsafe-link', 'generated-document'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || /(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|authorization)=/i.test(`${parsed.search}&${parsed.hash}`)) throw new OutputError('unsafe-content', 'Source provenance contains an unsafe URL; no source values are displayed.', 'unsafe-link', 'generated-document');
    unique.set(parsed.href, { ...source, url: parsed.href });
  }
  return [...unique.values()].sort((a, b) => compare(a.url, b.url));
}
function fieldNote(field: Field<unknown>): string {
  return field.state === 'available' ? '' : field.state === 'partial'
    ? `Partial source field (${field.diagnostics.map(item => escape(item.code)).join(', ')}).`
    : `Source field ${field.state} (${escape(field.diagnostic.code)}).`;
}
function textSection(title: string, field: Field<TextContent>): string {
  const content = value(field);
  // Plain-text source is escaped, Markdown source is preserved verbatim for evidence fidelity.
  const body = content === undefined ? '' : content.format === 'plain' ? content.text.split('\n').map(escape).join('\n') : content.text;
  return `## ${title}\n\n${[fieldNote(field), body === '' && content !== undefined ? '(Source field is explicitly empty.)' : body].filter(Boolean).join('\n\n')}`;
}
/** Exporter-owned source boundaries; imported headings cannot impersonate navigation. */
function passageSections(parts: readonly string[], body: string): Array<{ section: string; startByte: number; endByte: number }> {
  const sourceBody = parts.join('\n\n');
  let offset = body.length - sourceBody.length - 1;
  if (offset < 0 || body.slice(offset) !== `${sourceBody}\n`) throw new Error('Generated concept body does not preserve its source sections.');
  const sections: Array<{ section: string; startByte: number; endByte: number }> = [];
  for (const part of parts) {
    const heading = /^## (Description|Acceptance criteria|Comment|Source status|Relationships)\n\n/u.exec(part);
    if (heading && part.length > heading[0].length) sections.push({ section: heading[1]!, startByte: Buffer.byteLength(body.slice(0, offset + heading[0].length), 'utf8'), endByte: Buffer.byteLength(body.slice(0, offset + part.length), 'utf8') });
    offset += part.length + 2;
  }
  return sections;
}
/** Map only exporter-owned section ranges, never source-authored headings or filenames. */
function safetyRegions(content: string, body: string, sections: ReturnType<typeof passageSections>): OutputContentRegion[] {
  if (!content.endsWith(body)) return [];
  const fields: Readonly<Record<string, OutputSafetyField>> = { Description: 'description', 'Acceptance criteria': 'acceptance-criteria', Comment: 'comment' };
  const bytes = Buffer.from(body, 'utf8'); const offset = content.length - body.length;
  return sections.flatMap(section => Object.hasOwn(fields, section.section) ? [{
    field: fields[section.section]!, start: offset + bytes.subarray(0, section.startByte).toString('utf8').length,
    end: offset + bytes.subarray(0, section.endByte).toString('utf8').length,
  }] : []);
}
function collectionSummary(collection: Collection<unknown>): Record<string, unknown> {
  return 'items' in collection
    ? { state: collection.state, count: collection.items.length, ...('diagnostics' in collection ? { diagnostics: collection.diagnostics } : {}) }
    : { state: collection.state, diagnostic: collection.diagnostic };
}
function collectionNote(title: string, collection: Collection<unknown>): string {
  const status = 'items' in collection ? `${collection.items.length} retrieved; ${collection.state}` : collection.state;
  return `${title}: ${status}.`;
}
function stableEvidence(evidence: Evidence): Omit<Evidence, 'observedAt'> {
  const { observedAt: _observedAt, ...stable } = evidence;
  return stable;
}
function generatedAt(updatedAt: Field<string>, createdAt: Field<string>, fallback: string): string {
  return value(updatedAt) ?? value(createdAt) ?? fallback;
}
export function commentIdentity(comment: SourceComment): SourceIdentity {
  return { ...comment.ticket, immutableId: `comment:${canonicalJson([comment.ticket.immutableId, comment.immutableId])}` };
}
function kind(ticket: NormalizedTicket): RecordKind {
  const type = ticket.vendorMetadata.issueType;
  if (object(type) && type.subtask === true) return 'subtask';
  if (object(type) && type.hierarchyLevel === 1) return 'epic';
  return 'ticket';
}
function citations(urls: SourceUrl[]): { resource?: string; sources: Array<{ id: string; resource: string; title?: string }>; body: string } {
  const first = urls[0];
  return {
    ...(first === undefined ? {} : { resource: first.url }),
    sources: urls.slice(1).map((source, i) => ({ id: `source-${i + 1}`, resource: source.url, ...(source.label ? { title: source.label } : {}) })),
    body: first === undefined ? 'Source URL unavailable; the immutable source identity and source-field states are retained in metadata.'
      : urls.map((source, i) => `- [${escape(source.label ?? 'Original source')}](${source.url.replace(/\(/g, '%28').replace(/\)/g, '%29')}) [^${i === 0 ? 'origin' : `source-${i}`} ]`.replace(' ]', ']')).join('\n'),
  };
}

/** No I/O, clock, credentials or AI. The same source snapshot produces identical bytes. */
export function renderNormalizedBundle(tickets: readonly NormalizedTicket[], options: NormalizedExportOptions): NormalizedBundle {
  if (!isTimestamp(options.snapshotAt)) throw new Error('A stable ISO snapshotAt with an explicit offset is required.');
  const files: KnowledgeBundle = {};
  const regions = new Map<string, readonly OutputContentRegion[]>();
  const owners = new Map<string, string>();
  const inventory = new Map<string, NormalizedTicket>();
  const records: ExportedTicket[] = [];
  for (const ticket of tickets) {
    assertNormalizedTicket(ticket);
    const sourceTexts = new Map<string, TextContent['format']>();
    const textField = (field: Field<TextContent>, path: string[]): void => {
      const text = value(field); if (text) sourceTexts.set(JSON.stringify([...path, 'value', 'text']), text.format);
    };
    textField(ticket.description, ['description']); textField(ticket.acceptanceCriteria, ['acceptanceCriteria']);
    entries(ticket.comments).forEach((comment, index) => textField(comment.body, ['comments', 'items', String(index), 'body']));
    try { assertNoCredentials(ticket, sourceTexts); } catch (error) { throw withTicketContext(error, value(ticket.displayKey)); }
    const key = sourceIdentityKey(ticket.identity);
    if (inventory.has(key)) throw new Error('Duplicate immutable ticket identity in export snapshot.');
    inventory.set(key, ticket);
  }
  for (const target of options.externalTargets ?? []) {
    if (!target.state || target.state === 'local') throw new Error('External target inventory cannot create local records.');
  }
  const resolveRelationship = createRelationshipResolver([
    ...tickets.map(ticket => ({ identity: ticket.identity, ...(sourceKey(ticket) ? { displayKey: sourceKey(ticket)! } : {}) })),
    ...(options.externalTargets ?? []),
  ]);
  const sorted = [...tickets].sort((a, b) => compare(sourceIdentityKey(a.identity), sourceIdentityKey(b.identity)));
  function add(path: string, content: string, fields: readonly OutputContentRegion[] = []): void {
    if (Object.hasOwn(files, path)) throw new Error('Export identities or navigation paths collide.');
    files[path] = content; regions.set(path, fields);
  }
  const sources = new Map<string, { label: string; path: string; projects: Map<string, { label: string; path: string; tickets: Array<{ label: string; path: string }> }> }>();
  for (const ticket of sorted) {
    const ticketKey = safeTicketKey(value(ticket.displayKey));
    try {
      const ticketPath = conceptPath(ticket.identity);
      if (ticketKey !== undefined) owners.set(ticketPath, ticketKey);
      const title = value(ticket.title) || value(ticket.displayKey) || ticket.identity.immutableId;
      const label = value(ticket.displayKey) ? `${value(ticket.displayKey)}: ${title}` : title;
      const sourceId = hash([ticket.identity.connector, ticket.identity.instance]);
      const sourcePath = `sources/s-${sourceId}/index.md`;
      const source = sources.get(sourceId) ?? { label: `${ticket.identity.connector} / ${ticket.identity.instance}`, path: sourcePath, projects: new Map() };
      sources.set(sourceId, source);
      const projectData = ticket.vendorMetadata.project;
      const project = object(projectData) ? projectData : {};
      const projectId = typeof project.id === 'string' && project.id ? ['id', project.id] : ['unassigned'];
      const projectPath = `sources/s-${sourceId}/projects/p-${hash(projectId)}/index.md`;
      const projectLabel = [project.key, project.name].filter(item => typeof item === 'string' && item).join(': ') || 'Unassigned project';
      const group = source.projects.get(projectPath) ?? { label: projectLabel, path: projectPath, tickets: [] };
      source.projects.set(projectPath, group);
      group.tickets.push({ label, path: ticketPath });
      const provenance = citations(sourceLinks(ticket.sourceUrls));
      const body = [
        'Imported source facts. Source status and comments are not human verification or generated interpretation.',
        `[Source index](${relativeLink(ticketPath, sourcePath)}) · [Project index](${relativeLink(ticketPath, projectPath)})`,
        textSection('Description', ticket.description), textSection('Acceptance criteria', ticket.acceptanceCriteria),
        `## Source status\n\n${value(ticket.status) ? escape(value(ticket.status)!.label) : fieldNote(ticket.status)}`,
        `## Retrieval coverage\n\n${[collectionNote('Comments', ticket.comments), collectionNote('Relationships', ticket.relationships), collectionNote('Attachments', ticket.attachments)].join('\n\n')}`,
      ];
      const relations: Record<string, unknown>[] = [];
      if (entries(ticket.relationships).length) {
        const lines: string[] = [];
        for (const relation of [...entries(ticket.relationships)].sort((a, b) => compare(canonicalJson(a), canonicalJson(b)))) {
          const target = relation.target;
          const isIdentity = 'immutableId' in target;
          const resolved = resolveRelationship(target);
          const local = resolved.state === 'local' ? inventory.get(sourceIdentityKey(resolved.identity)) : undefined;
          const targetLabel = local ? value(local.displayKey) || value(local.title) || local.identity.immutableId : isIdentity ? target.immutableId : 'displayKey' in target && typeof target.displayKey === 'string' ? target.displayKey : 'Unresolved source target';
          const link = local ? relativeLink(ticketPath, conceptPath(local.identity)) : undefined;
          const relationshipSources = sourceLinks(relation.sourceUrls);
          const resolution = resolved.state;
          const edge = { kind: relation.kind, ...(relation.label ? { label: relation.label } : {}), ...(resolved.state === 'local' ? {} : { diagnostic: resolved.diagnostic }), source_type: relation.sourceType, direction: relation.direction, resolution, source_identity: relation.source, target_identity: target, source_urls: relation.sourceUrls, vendor: relation.vendorMetadata, ...(relation.immutableId ? { immutable_id: relation.immutableId } : {}), ...(link ? { target: link } : {}) };
          relations.push(edge);
          lines.push(`- ${escape(relation.kind)} (${escape(relation.label ?? relation.sourceType)}, ${relation.direction}): ${link ? `[${escape(targetLabel)}](${link})` : escape(targetLabel)}${local ? '' : ` [${resolution}${resolution === 'inaccessible' ? '' : '; availability unknown'}]`}${relationshipSources.map(source => ` · [${escape(source.label ?? 'Relationship source')}](${source.url})`).join('')}`);
        }
        body.push(`## Relationships\n\n${lines.join('\n')}`);
      }
      const comments = [...entries(ticket.comments)].sort((a, b) => compare(a.immutableId, b.immutableId));
      if (comments.length) body.push(`## Comments\n\n${comments.map(comment => `- [Comment ${escape(comment.immutableId)}](${relativeLink(ticketPath, conceptPath(commentIdentity(comment)))})`).join('\n')}`);
      const attachments = [...entries(ticket.attachments)].sort((a, b) => compare(a.immutableId, b.immutableId));
      if (attachments.length) body.push(`## Attachment references\n\nMetadata and links only; attachment content was not downloaded.\n\n${attachments.map(attachment => `- ${escape(value(attachment.filename) ?? attachment.immutableId)}${sourceLinks(attachment.sourceUrls).map(source => ` · [${escape(source.label ?? 'Source')}](${source.url})`).join('')}`).join('\n')}`);
      body.push(`## Provenance\n\n${provenance.body}`);
      const document = exportConcept({ identity: ticket.identity, kind: kind(ticket), title: label, body: body.join('\n\n'), ...(provenance.resource ? { resource: provenance.resource } : {}), sources: provenance.sources, vendorMetadata: json(ticket.vendorMetadata), ...(value(ticket.status) ? { sourceStatus: value(ticket.status)!.label } : {}) }, { at: generatedAt(ticket.updatedAt, ticket.createdAt, options.snapshotAt), ...(options.by ? { by: options.by } : {}) });
      const concept = parseConcept(document.content);
      const extension = concept.metadata.x_contextory as Record<string, unknown>;
      extension.origin = 'imported-source';
      extension.fields = json({ display_key: ticket.displayKey, title: ticket.title, description: { state: ticket.description.state }, acceptance_criteria: { state: ticket.acceptanceCriteria.state }, status: ticket.status, created_at: ticket.createdAt, updated_at: ticket.updatedAt });
      extension.evidence = json(stableEvidence(ticket.evidence));
      extension.coverage = json({ comments: collectionSummary(ticket.comments), relationships: collectionSummary(ticket.relationships), attachments: collectionSummary(ticket.attachments) });
      extension.attachments = json(attachments);
      extension.relations = json(relations);
      const sections = passageSections(body, concept.body);
      extension.passage_sections = sections;
      const serialized = serializeConcept(concept);
      add(document.path, serialized, safetyRegions(serialized, concept.body, sections));
      for (const comment of comments) {
        const identity = commentIdentity(comment);
        const path = conceptPath(identity);
        if (ticketKey !== undefined) owners.set(path, ticketKey);
        const cited = citations(sourceLinks(comment.sourceUrls));
        const commentBody = [`Imported source comment; not a newer authoritative replacement for requirements.`, `[Ticket](${relativeLink(path, ticketPath)})`, textSection('Comment', comment.body), `## Provenance\n\n${cited.body}`];
        const record = exportConcept({ identity, kind: 'comment', title: `${label} / comment ${comment.immutableId}`, body: commentBody.join('\n\n'), ...(cited.resource ? { resource: cited.resource } : {}), sources: cited.sources, vendorMetadata: json(comment.vendorMetadata) }, { at: generatedAt(comment.updatedAt, comment.createdAt, options.snapshotAt), ...(options.by ? { by: options.by } : {}) });
        const parsed = parseConcept(record.content);
        Object.assign(parsed.metadata.x_contextory as object, { origin: 'imported-source', ticket: comment.ticket, source_comment_id: comment.immutableId, author: comment.author, created_at: comment.createdAt, updated_at: comment.updatedAt, body_state: comment.body.state, evidence: stableEvidence(comment.evidence), relations: [{ kind: 'comment-of', target: relativeLink(path, ticketPath) }] });
        const sections = passageSections(commentBody, parsed.body);
        (parsed.metadata.x_contextory as Record<string, unknown>).passage_sections = sections;
        const serialized = serializeConcept({ ...parsed, metadata: json(parsed.metadata) });
        add(record.path, serialized, safetyRegions(serialized, parsed.body, sections));
      }
      // Includes all child comments, so comment edits change the ticket export checkpoint hash.
      const managed = Object.fromEntries([ticketPath, ...comments.map(comment => conceptPath(commentIdentity(comment)))].sort(compare).map(path => [path, files[path]!]));
      records.push({ identity: ticket.identity, ...(sourceKey(ticket) === undefined ? {} : { sourceKey: sourceKey(ticket)! }), contentHash: contentHash(managed).value, outputPath: ticketPath });
    } catch (error) { throw withTicketContext(error, ticketKey); }
  }
  for (const source of [...sources.values()].sort((a, b) => compare(a.path, b.path))) {
    const projects = [...source.projects.values()].sort((a, b) => compare(a.path, b.path));
    add(source.path, `# ${escape(source.label)}\n\n[Bundle index](${relativeLink(source.path, 'index.md')})\n\n${projects.map(project => `- [${escape(project.label)}](${relativeLink(source.path, project.path)})`).join('\n')}\n`);
    for (const project of projects) add(project.path, `# ${escape(project.label)}\n\n[Source index](${relativeLink(project.path, source.path)})\n\n${project.tickets.sort((a, b) => compare(a.path, b.path)).map(ticket => `- [${escape(ticket.label)}](${relativeLink(project.path, ticket.path)})`).join('\n')}\n`);
  }
  add('index.md', `---\nokf_version: "${OKF_VERSION}"\n---\n\n# Contextory knowledge bundle\n\nImported source facts with explicit retrieval coverage. Human notes are maintained separately from managed output.\n\n${[...sources.values()].sort((a, b) => compare(a.path, b.path)).map(source => `- [${escape(source.label)}](${source.path})`).join('\n')}\n`);
  for (const [path, content] of Object.entries(files)) {
    try { assertSafeOutputContent(content, path, regions.get(path)); }
    catch (error) { throw withTicketContext(error, owners.get(path)); }
  }
  const validation = validateBundle(files, { profile: true });
  if (!validation.valid || validation.diagnostics.length) throw new Error('Generated bundle failed profile or link validation; no source values are displayed.');
  return { files: addPortableArchive(files), tickets: records };
}
