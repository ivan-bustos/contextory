import { sourceIdentityKey } from '../core/model.js';
import { assertNormalizedTicket } from '../core/validation.js';
import type { Collection, NormalizedTicket } from '../core/model.js';
import { collectPages } from './contract.js';
import type { Connector, PageRequest } from './contract.js';

/** A core consumer of the contract, with no vendor-specific imports or assumptions. */
export async function readScopeSnapshot(connector: Connector, scopeId: string, options: Omit<PageRequest, 'pageCursor'> = {}): Promise<Collection<NormalizedTicket>> {
  const tickets = await collectPages(request => connector.listTickets({ ...request, scopeId }), options);
  if (tickets.state !== 'complete' && tickets.state !== 'partial') return tickets;
  const seen = new Set<string>();
  const items: NormalizedTicket[] = [];
  for (const ticket of tickets.items) {
    assertNormalizedTicket(ticket);
    if (ticket.identity.connector !== connector.id || ticket.identity.instance !== connector.instance) throw new Error('Connector returned a ticket from a different source instance.');
    const key = sourceIdentityKey(ticket.identity);
    if (seen.has(key)) throw new Error('Connector returned a duplicate immutable ticket identity.');
    seen.add(key);
    const comments = await collectPages(request => connector.listComments({ ...request, ticket: ticket.identity }), options);
    const relationships = await collectPages(request => connector.listRelationships({ ...request, ticket: ticket.identity }), options);
    const hydrated = { ...ticket, comments, relationships };
    assertNormalizedTicket(hydrated);
    items.push(hydrated);
  }
  return { ...tickets, items };
}
