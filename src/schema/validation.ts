import { Ajv2020 } from 'ajv/dist/2020.js';
import { fullFormats } from 'ajv-formats/dist/formats.js';
import configSchema from '../../schemas/contextory.config.schema.json' with { type: 'json' };
import downloadSchema from '../../schemas/contextory.download.schema.json' with { type: 'json' };

// Compile bundled schemas once. No network loading, coercion, defaults or mutation.
const validator = new Ajv2020({ strict: true, allErrors: false, formats: fullFormats, ownProperties: true });
const config = validator.compile(configSchema);
const download = validator.compile(downloadSchema);

export class SchemaValidationError extends Error {
  constructor(kind: 'configuration' | 'download') {
    super(kind === 'configuration'
      ? 'Configuration does not match contextory.config.schema.json. No values were displayed.'
      : 'Downloaded JSON does not match contextory.download.schema.json. No source values were displayed.');
    this.name = 'SchemaValidationError';
  }
}

export function assertConfigSchema(value: unknown): void {
  if (!config(value)) throw new SchemaValidationError('configuration');
}
export function assertDownloadSchema(value: unknown): void {
  if (!download(value)) throw new SchemaValidationError('download');
}
