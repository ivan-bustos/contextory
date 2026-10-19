import { inspect } from 'node:util';

/** A safe error deliberately carries no input value, remote response or cause. */
export class JiraApiTokenCredentialError extends Error {
  constructor() { super('The external Jira email and API token credential is invalid.'); this.name = 'JiraApiTokenCredentialError'; }
}
export interface JiraApiTokenCredentialInput {
  readonly email: string;
  readonly apiToken: string;
}

/**
 * Opaque externally supplied scoped API token credential. Scope and expiry cannot
 * be inferred from an opaque token: Jira enforces them on each gateway request.
 * Neither email nor token is exposed by JSON, enumerable properties or inspection.
 */
export class JiraApiTokenCredential {
  readonly #email: string;
  readonly #apiToken: string;
  constructor(input: JiraApiTokenCredentialInput) {
    if (!input || typeof input !== 'object'
      || typeof input.email !== 'string' || input.email.length > 320 || !/^[^\s:@]+@[^\s:@]+$/.test(input.email) || /[\u0000-\u0020\u007f]/u.test(input.email)
      || typeof input.apiToken !== 'string' || input.apiToken.length === 0 || input.apiToken.length > 16_384 || /[\u0000-\u0020\u007f]/u.test(input.apiToken)) throw new JiraApiTokenCredentialError();
    this.#email = input.email;
    this.#apiToken = input.apiToken;
    Object.freeze(this);
  }
  /** Internal fixed-origin HTTPS transport use only. Never log the returned value. */
  authorizationHeader(): string { return `Basic ${Buffer.from(`${this.#email}:${this.#apiToken}`, 'utf8').toString('base64')}`; }
  toJSON() { return { type: 'JiraApiTokenCredential', credential: '[REDACTED]' }; }
  [inspect.custom]() { return this.toJSON(); }
  toString(): string { return '[JiraApiTokenCredential REDACTED]'; }
}
