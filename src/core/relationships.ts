import { assertSourceIdentity, sourceIdentityKey } from './model.js';
import type { Diagnostic, RelationshipTarget, SourceIdentity, UnresolvedRelationshipTarget } from './model.js';

/** Only records actually supplied by the caller may become local links. */
export interface RelationshipInventoryEntry {
  readonly identity: SourceIdentity;
  readonly displayKey?: string;
  readonly state?: 'local' | 'external' | 'inaccessible';
  readonly diagnostic?: Diagnostic;
}

export type RelationshipResolution =
  | { readonly state: 'local'; readonly identity: SourceIdentity }
  | { readonly state: 'external' | 'inaccessible'; readonly identity: SourceIdentity; readonly diagnostic: Diagnostic }
  | { readonly state: 'unresolved'; readonly reference: UnresolvedRelationshipTarget; readonly diagnostic: Diagnostic };

export function isUnresolvedRelationshipTarget(target: RelationshipTarget): target is UnresolvedRelationshipTarget {
  return 'state' in target && target.state === 'unresolved';
}

const keyReference = (connector: string, instance: string, displayKey: string): string => JSON.stringify([connector, instance, displayKey]);
const copyIdentity = (identity: SourceIdentity): SourceIdentity => ({ connector: identity.connector, instance: identity.instance, immutableId: identity.immutableId });

/** No provider lookup, graph traversal, key-derived identity, or placeholder record. */
export function createRelationshipResolver(inventory: readonly RelationshipInventoryEntry[]): (target: RelationshipTarget) => RelationshipResolution {
  const identities = new Map<string, RelationshipInventoryEntry>();
  const keys = new Map<string, RelationshipInventoryEntry[]>();
  for (const input of inventory) {
    const key = sourceIdentityKey(input.identity);
    if (identities.has(key)) throw new Error('Relationship inventory contains a duplicate immutable identity.');
    if (input.state !== undefined && !['local', 'external', 'inaccessible'].includes(input.state)) throw new Error('Relationship inventory has an invalid availability state.');
    const entry: RelationshipInventoryEntry = { ...input, identity: copyIdentity(input.identity), ...(input.diagnostic ? { diagnostic: { ...input.diagnostic } } : {}) };
    identities.set(key, entry);
    if (entry.displayKey !== undefined) {
      if (typeof entry.displayKey !== 'string' || !entry.displayKey.trim()) throw new Error('Relationship inventory display keys must be nonempty strings.');
      const reference = keyReference(entry.identity.connector, entry.identity.instance, entry.displayKey);
      const matches = keys.get(reference) ?? [];
      matches.push(entry);
      keys.set(reference, matches);
    }
  }
  function resolved(entry: RelationshipInventoryEntry): RelationshipResolution {
    const identity = copyIdentity(entry.identity);
    if (entry.state === 'inaccessible') return { state: 'inaccessible', identity, diagnostic: { ...(entry.diagnostic ?? { code: 'relationship-target-inaccessible', message: 'The target was explicitly reported inaccessible; no local target record is available.' }) } };
    if (entry.state === 'external') return { state: 'external', identity, diagnostic: { ...(entry.diagnostic ?? { code: 'relationship-target-external', message: 'The target is outside the supplied local record inventory.' }) } };
    return { state: 'local', identity };
  }
  return target => {
    if (isUnresolvedRelationshipTarget(target)) {
      if (!target.connector.trim() || !target.instance.trim() || 'immutableId' in target || !target.diagnostic.code.trim() || !target.diagnostic.message.trim()
        || (target.displayKey !== undefined && !target.displayKey.trim())) throw new Error('Invalid unresolved relationship reference.');
      const matches = target.displayKey === undefined ? [] : keys.get(keyReference(target.connector, target.instance, target.displayKey)) ?? [];
      if (matches.length === 1) return resolved(matches[0]!);
      const reference = { ...target, diagnostic: { ...target.diagnostic } };
      const diagnostic = matches.length > 1
        ? { code: 'relationship-target-ambiguous', message: 'The source key matches multiple supplied identities; no local target was selected.' }
        : { ...target.diagnostic };
      return { state: 'unresolved', reference, diagnostic };
    }
    assertSourceIdentity(target);
    const entry = identities.get(sourceIdentityKey(target));
    return entry ? resolved(entry) : { state: 'external', identity: copyIdentity(target), diagnostic: { code: 'relationship-target-not-in-inventory', message: 'The target is not in the supplied local inventory. Scope and accessibility are unknown; absence does not mean deletion.' } };
  };
}
