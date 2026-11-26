import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { createEvidence, isTimestamp } from '../../core/evidence.js';
import { available, missing } from '../../core/model.js';
import type { NormalizedTicket, SourceComment, SourceIdentity, TextContent } from '../../core/model.js';
import { SyncSourceError } from '../../sync/source.js';
import type { SyncSource } from '../../sync/source.js';

const api = 'https://api.github.com';
const maxBody = 16 * 1024 * 1024;
const maxPages = 10_000;
const invalid = (): never => { throw new SyncSourceError('retrieval-failed'); };
const object = (input: unknown): Record<string, unknown> =>
  input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : invalid();
const positive = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid();
const timestamp = (value: unknown): string => isTimestamp(value) ? value : invalid();
const markdown = (value: string): TextContent => ({ format: 'markdown', text: value });
const body = (value: unknown): string | null => value === null || typeof value === 'string' ? value : invalid();
const unsupported = { state: 'unsupported', diagnostic: { code: 'github-not-requested', message: 'Not retrieved by the GitHub Issues adapter.' } } as const;

export function extractAcceptanceCriteria(value: string): string | undefined {
  const blocks = unified().use(remarkParse).use(remarkGfm).parse(value).children;
  const index = blocks.findIndex(node => node.type === 'heading' &&
    node.children.length === 1 && node.children[0]?.type === 'text' &&
    /^(?:acceptance criteria|criterios de aceptación)\s*:?$/iu.test(node.children[0].value.trim()));
  if (index < 0) return undefined;
  const heading = blocks[index]!;
  if (heading.type !== 'heading') return undefined;
  const first = heading.position?.end.offset;
  const end = blocks.slice(index + 1).find(node => node.type === 'heading' && node.depth <= heading.depth)?.position?.start.offset;
  return first === undefined ? undefined : value.slice(first, end).trim() || undefined;
}

async function parse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return invalid();
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBody) return invalid();
      chunks.push(chunk.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } finally {
    // A body may be over the limit, malformed, aborted, or fully consumed.
    void reader.cancel().catch(() => {});
  }
}

interface Options { instance: string; repository: string; token: string; fetch: typeof fetch }
export class GitHubIssuesSource implements SyncSource {
  readonly id = 'github';
  readonly discoveryMode = 'full';
  readonly instance: string;
  readonly #path: string;
  readonly #web: string;
  readonly #repositoryId: number;
  readonly #options: Options;
  private constructor(options: Options, repositoryId: number) {
    this.instance = options.instance;
    this.#path = '/repos/' + options.repository;
    this.#web = 'https://github.com/' + options.repository;
    this.#repositoryId = repositoryId;
    this.#options = options;
  }
  static async connect(options: Options, signal?: AbortSignal): Promise<GitHubIssuesSource> {
    if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/iu.test(options.repository) ||
        /\/\.{1,2}$/u.test(options.repository) || !/^[A-Za-z0-9_\-]+$/u.test(options.token)) return invalid();
    const bootstrap = new GitHubIssuesSource(options, 0);
    const metadata = object((await bootstrap.#get(bootstrap.#path, signal)).data);
    if (typeof metadata.full_name !== 'string' || metadata.full_name.toLowerCase() !== options.repository.toLowerCase()) return invalid();
    return new GitHubIssuesSource(options, positive(metadata.id));
  }
  async #get(path: string, signal?: AbortSignal): Promise<{ data: unknown; links: string | null }> {
    const timeout = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.#options.fetch(api + path, {
        method: 'GET', redirect: 'error', signal: requestSignal,
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + this.#options.token, 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (!response.ok || response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 429 || response.status === 403 &&
          (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))) {
          throw new SyncSourceError('rate-limited');
        }
        if ([401, 403, 404].includes(response.status)) throw new SyncSourceError('access-denied', false);
        throw new SyncSourceError('retrieval-failed', response.status >= 500);
      }
      return { data: await parse(response), links: response.headers.get('link') };
    } catch (error) {
      if (error instanceof SyncSourceError) throw error;
      return invalid();
    }
  }
  async #page(path: string, query: URLSearchParams, page: number, signal?: AbortSignal) {
    if (!Number.isInteger(page) || page < 1 || page > maxPages) return invalid();
    query.set('page', String(page));
    const { data, links } = await this.#get(path + '?' + query, signal);
    if (!Array.isArray(data)) return invalid();
    const next = [...(links ?? '').matchAll(/<([^>]+)>;\s*rel="next"/gu)];
    if (next.length > 1) return invalid();
    if (next.length) {
      const raw = next[0]?.[1];
      let url: URL;
      try { url = new URL(raw ?? ''); } catch { return invalid(); }
      // GitHub may use /repositories/{id} in Link. Never fetch a supplied URL.
      const numericPath = path.replace(this.#path, '/repositories/' + this.#repositoryId);
      if (url.origin !== api || url.username || url.password || url.hash ||
        ![path, numericPath].includes(url.pathname) || url.searchParams.get('page') !== String(page + 1)) return invalid();
    }
    return { values: data, hasNext: next.length === 1 };
  }
  #identity(number: number): SourceIdentity {
    return { connector: this.id, instance: this.instance, immutableId: `${this.#repositoryId}:${number}` };
  }
  async discover(request: Parameters<SyncSource['discover']>[0]) {
    const size = request.pageSize;
    const cursor = request.pageCursor;
    const prefix = `github-v1:${this.#repositoryId}:${size}:`;
    if (cursor !== undefined && (!cursor.startsWith(prefix) || !/^\d{1,5}$/u.test(cursor.slice(prefix.length)))) return invalid();
    const page = cursor ? Number(cursor.slice(prefix.length)) : 1;
    const { values, hasNext } = await this.#page(this.#path + '/issues',
      new URLSearchParams({ state: 'all', sort: 'created', direction: 'asc', per_page: String(size) }), page, request.signal);
    if (values.length > size || hasNext && values.length === 0) return invalid();
    const items = values.flatMap(raw => {
      const item = object(raw);
      if ('pull_request' in item) return [];
      const number = positive(item.number);
      return [{ identity: this.#identity(number), sourceUpdatedAt: timestamp(item.updated_at) }];
    });
    return { items, nextCursor: hasNext ? prefix + (page + 1) : null };
  }
  async read(identity: SourceIdentity, request: Parameters<SyncSource['read']>[1]): Promise<NormalizedTicket> {
    const [repo, issue, extra] = identity.immutableId.split(':');
    if (identity.connector !== this.id || identity.instance !== this.instance ||
        repo !== String(this.#repositoryId) || !issue || !/^[1-9]\d*$/u.test(issue) || extra !== undefined) return invalid();
    const number = positive(Number(issue));
    const path = this.#path + '/issues/' + number;
    const url = this.#web + '/issues/' + number;
    const sourceUrls = [{ url }];
    request.onActivity?.({ phase: 'reading-ticket' });
    const raw = object((await this.#get(path, request.signal)).data);
    if ('pull_request' in raw || raw.number !== number || typeof raw.title !== 'string' || !raw.title.trim() ||
        raw.state !== 'open' && raw.state !== 'closed') return invalid();
    const original = body(raw.body);
    const criteria = original === null ? undefined : extractAcceptanceCriteria(original);
    const updated = timestamp(raw.updated_at);
    const expected = raw.comments === 0 ? 0 : positive(raw.comments);
    const comments: SourceComment[] = [];
    const seen = new Set<number>();
    request.onActivity?.({ phase: 'reading-comments' });
    // Read even an expected-empty list: an issue can change between requests.
    for (let page = 1; ; page++) {
      const { values, hasNext } = await this.#page(path + '/comments', new URLSearchParams({ per_page: '100' }), page, request.signal);
      if (values.length > 100 || hasNext && !values.length) return invalid();
      for (const item of values) {
        const entry = object(item);
        const id = positive(entry.id);
        if (seen.has(id) || comments.length >= expected) return invalid();
        seen.add(id);
        const content = body(entry.body);
        const commentUrls = [{ url: `${url}#issuecomment-${id}` }];
        const fields = {
          immutableId: String(id), ticket: identity, body: content === null ? missing('No comment body.') : available(markdown(content)),
          author: missing('Author metadata is not imported.'), createdAt: available(timestamp(entry.created_at)),
          updatedAt: available(timestamp(entry.updated_at)), sourceUrls: commentUrls, vendorMetadata: {},
        };
        comments.push({ ...fields, evidence: createEvidence({ subject: { kind: 'comment', identity, immutableId: String(id) },
          sourceVersion: fields.updatedAt, content: fields, observedAt: new Date().toISOString(), sourceUrls: commentUrls }) });
      }
      if (!hasNext) break;
    }
    if (comments.length !== expected) return invalid();
    const facts = {
      identity, displayKey: available('#' + number), title: available(raw.title),
      description: original === null ? missing('No GitHub issue body.') : available(markdown(original)),
      acceptanceCriteria: criteria === undefined ? missing('No acceptance criteria section.') : available(markdown(criteria)),
      status: available({ id: raw.state, label: raw.state, category: raw.state === 'open' ? 'active' as const : 'unknown' as const }),
      createdAt: available(timestamp(raw.created_at)), updatedAt: available(updated),
      sourceUrls, comments: { state: 'complete' as const, items: comments }, relationships: unsupported, attachments: unsupported,
      vendorMetadata: { project: { id: String(this.#repositoryId), name: this.#options.repository } },
    };
    return { ...facts, evidence: createEvidence({ subject: { kind: 'ticket', identity }, sourceVersion: facts.updatedAt,
      content: facts, observedAt: new Date().toISOString(), sourceUrls }) };
  }
}
