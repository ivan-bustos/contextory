import { collectPages } from '../connectors/contract.js';
import { FixtureConnector } from '../connectors/fixture.js';
import type { FixtureOptions } from '../connectors/fixture.js';
import type { ContextoryConfig } from '../config/index.js';
import { sourceIdentityKey } from '../core/model.js';
import type { NormalizedTicket, SourceIdentity } from '../core/model.js';
import type { SyncSource } from './source.js';
import { SyncSourceError } from './source.js';

/** The built-in CLI demonstration is synthetic and makes no network requests. */
export class FixtureSyncSource implements SyncSource {
  readonly id = 'storyboard-fixture';
  readonly instance: string;
  readonly discoveryMode = 'full';
  private readonly connector: FixtureConnector;
  private readonly scopeId: string;
  constructor(config: ContextoryConfig, options: FixtureOptions = {}) {
    this.instance = config.source.instance; this.scopeId = config.source.scope.value;
    this.connector = new FixtureConnector({ ...options, instance: this.instance, ...(config.fields.acceptanceCriteria ? { acceptanceCriteriaField: config.fields.acceptanceCriteria } : {}) });
  }
  async discover(request: Parameters<SyncSource['discover']>[0]): ReturnType<SyncSource['discover']> {
    const page = await this.connector.listTickets({ ...request, scopeId: this.scopeId });
    if (page.state !== 'page') throw new SyncSourceError('retrieval-failed');
    return { items: page.items.map(ticket => ({ identity: ticket.identity, ...('value' in ticket.displayKey ? { sourceKey: ticket.displayKey.value } : {}), ...('value' in ticket.updatedAt ? { sourceUpdatedAt: ticket.updatedAt.value } : {}) })), nextCursor: page.nextCursor, complete: page.coverage === 'complete', discoveryMode: 'full' };
  }
  async read(identity: SourceIdentity, request: Parameters<SyncSource['read']>[1]): Promise<NormalizedTicket> {
    // The fixture adapter intentionally has no single-ticket API; bounded synthetic
    // paging locates the requested item. Live adapters retrieve immutable IDs directly.
    let cursor: string | undefined;
    while (true) {
      const page = await this.connector.listTickets({ scopeId: this.scopeId, pageSize: 100, ...(cursor ? { pageCursor: cursor } : {}), ...request });
      if (page.state !== 'page') throw new SyncSourceError('retrieval-failed');
      const ticket = page.items.find(item => sourceIdentityKey(item.identity) === sourceIdentityKey(identity));
      if (ticket) {
        const comments = await collectPages(options => this.connector.listComments({ ...options, ticket: identity }), request);
        const relationships = await collectPages(options => this.connector.listRelationships({ ...options, ticket: identity }), request);
        return { ...ticket, comments, relationships };
      }
      if (page.nextCursor === null) throw new SyncSourceError('retrieval-failed', false);
      cursor = page.nextCursor;
    }
  }
}
