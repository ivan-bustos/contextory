/** Only source issue keys, never immutable IDs, URLs, labels or arbitrary text. */
export function safeTicketKey(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 64 && /^[A-Z][A-Z0-9_]*-[1-9][0-9]*(?![\s\S])/u.test(value) ? value : undefined;
}

// Diagnostic context is private: do not inspect an error's own fields or accessors.
const tickets = new WeakMap<object, string>();
export function withTicketContext(error: unknown, key: unknown): unknown {
  const ticket = safeTicketKey(key);
  if (error !== null && typeof error === 'object' && ticket !== undefined && !tickets.has(error)) tickets.set(error, ticket);
  return error;
}
export function ticketForError(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' ? tickets.get(error) : undefined;
}
