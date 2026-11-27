import { unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertSafePath } from '../config/files.js';
import { pathsOverlap, validateRelativePath } from '../config/schema.js';
import { canonicalJson } from '../core/evidence.js';
import { downloadBinding } from '../download/config.js';
import type { DownloadConfig } from '../download/config.js';
import { convertedSourcePath, downloadDirectory, envelopeFingerprint, readDownloadState, readEnvelope, readTrackedEnvelope, ticketId, ticketPath, withDownloadLock } from '../download/store.js';
import type { DownloadEnvelope } from '../download/store.js';
import { renderNormalizedBundle } from '../export/normalized.js';
import { addPortableArchive, parsePortablePack } from '../retrieval/archive.js';
import { parseConcept, serializeConcept } from '../export/okf.js';
import { portablePathKey } from '../output/policy.js';
import { RecoverableOutputWriter } from '../output/writer.js';
import type { OutputFaultPoint, OutputLease } from '../output/writer.js';
import { durableReplace, exists, readPrivateFile, removeAbandonedLock, RunLock, safeDirectory, syncDirectory } from '../state/files.js';
import { StateError } from '../state/schema.js';

interface ConversionState {
  schemaVersion: 1;
  binding: string;
  output: string;
  /** Last successfully converted source revision, including an older revision awaiting refresh. */
  sources: Record<string, string>;
}
export interface ConversionOptions {
  root: string;
  config: DownloadConfig;
  output?: string;
  itemsPerIteration: number;
  iterations: number;
  signal?: AbortSignal;
  onIteration?: (result: ConversionResult) => void;
  /** Synthetic fault injection only, never source text. */
  fault?: (point: 'after-output' | 'after-archive' | 'after-receipt' | 'before-remove' | 'after-remove') => void;
  outputFault?: (point: OutputFaultPoint, path?: string) => void;
}
export interface ConversionResult {
  status: 'complete' | 'paused';
  iterations: number;
  converted: number;
  remaining: number;
  output: string;
}
const fail = (): never => { throw new StateError('conversion-blocked', 'Conversion state, output, or source changed. Keep all files and resolve the local conflict before retrying.'); };
const hash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
function count(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 10000) throw new StateError('conversion-limit', 'Items per iteration and iterations must each be an integer from 1 to 10000.');
}
function readState(path: string, binding: string, output?: string): ConversionState | undefined {
  if (!exists(path)) return undefined;
  try {
    const value = JSON.parse(readPrivateFile(path)) as ConversionState;
    if (!value || Object.keys(value).some(key => !['schemaVersion', 'binding', 'output', 'sources'].includes(key))
      || value.schemaVersion !== 1 || value.binding !== binding || validateRelativePath(value.output) !== value.output
      || (output !== undefined && value.output !== output) || !value.sources
      || Array.isArray(value.sources) || typeof value.sources !== 'object'
      || !Object.entries(value.sources).every(([id, fingerprint]) => hash(id) && hash(fingerprint))) return fail();
    return value;
  } catch { return fail(); }
}
function readArchive(root: string, id: string, fingerprint: string): DownloadEnvelope {
  const envelope = readEnvelope(convertedSourcePath(root, id, fingerprint));
  if (envelope.id !== id || envelopeFingerprint(envelope) !== fingerprint || envelope.conversion.status !== 'converted') return fail();
  return envelope;
}

/** Local only. A full-run lock also excludes downloader start/resume, across all iterations. */
export function convertDownloads(options: ConversionOptions): ConversionResult {
  count(options.itemsPerIteration); count(options.iterations);
  const root = resolve(options.root); assertSafePath(root, 'directory');
  const requested = options.output === undefined ? undefined : validateRelativePath(options.output);
  // Tracked inputs are individual hash-named .json files directly in the download directory.
  // Reserve one child for generated output and notes; generic overlapping paths stay disallowed.
  const defaultOutput = `${options.config.downloadDirectory}/okf`;
  const checkOutput = (output: string): void => {
    const normalized = portablePathKey(output);
    if (pathsOverlap(normalized, 'contextory.config.json')
      || (output !== defaultOutput && pathsOverlap(normalized, portablePathKey(options.config.downloadDirectory)))) {
      throw new StateError('conversion-output', 'Conversion output must be separate from downloads or use their reserved okf subdirectory.');
    }
  };
  if (requested !== undefined) checkOutput(requested);
  readDownloadState(root, options.config); // Never initialize a download or infer a provider.
  const directory = join(root, '.contextory', 'conversion-v1');
  const statePath = join(directory, 'state.json');
  const runPath = join(downloadDirectory(root), 'run.lock');
  removeAbandonedLock(runPath);
  const runLock = new RunLock(runPath);
  const binding = downloadBinding(options.config);
  let converted = 0; let iterations = 0;
  try {
    return withDownloadLock(root, () => {
      const download = readDownloadState(root, options.config);
      if (download.write) throw new StateError('download-recovery-required', 'The downloader has an unfinished JSON write. Resume it before converting.');
      if (readPrivateFile(join(root, '.contextory', '.gitignore')) !== '*\n') return fail();
      const existing = readState(statePath, binding, requested);
      const output = existing?.output ?? requested ?? validateRelativePath(defaultOutput);
      checkOutput(output);
      let state: ConversionState = existing ?? { schemaVersion: 1, binding, output, sources: {} };
      const result = (remaining: number): ConversionResult => ({ status: remaining === 0 ? 'complete' : 'paused', iterations, converted, remaining, output: `${output}/generated` });
      // All tracked inputs must validate, including sources previously removed from the queue.
      const current = new Map(Object.entries(download.tickets).map(([id, record]) => [id, readTrackedEnvelope(root, options.config, id, record)]));
      const committed = new Map(Object.entries(state.sources).map(([id, fingerprint]) => [id, readArchive(root, id, fingerprint)]));
      for (const id of committed.keys()) if (!current.has(id)) return fail();
      const pending = [...current.entries()].filter(([id, envelope]) => state.sources[id] !== envelopeFingerprint(envelope) || exists(ticketPath(root, options.config, id))).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      const layout = { generated: `${output}/generated`, notes: `${output}/notes` };
      for (const path of [directory, join(root, '.contextory', 'state'), join(root, layout.generated), join(root, layout.notes)]) safeDirectory(path);
      // Binding is durable before a writer journal exists, including a first-run interruption.
      if (!exists(statePath)) durableReplace(statePath, `${canonicalJson(state)}\n`, 'checkpoint');
      const outputLockPath = join(root, layout.generated, '.contextory-run.lock');
      removeAbandonedLock(outputLockPath);
      const outputLock = new RunLock(outputLockPath);
      const lease: OutputLease = { root, generated: layout.generated, assertActive: () => { runLock.assertActive(); outputLock.assertActive(); }, prepareExport: () => { runLock.assertActive(); outputLock.assertActive(); } };
      try {
        const writer = new RecoverableOutputWriter({ root, layout, lease, namespace: 'conversion-v1', ...(options.outputFault ? { fault: options.outputFault } : {}) });
        const recovered = writer.recover();
        if (recovered?.status === 'conflict') return fail();
        // Detect modifications even when the queue is empty. Never bless manually edited output.
        const inventory = writer.inventory();
        if (inventory.state === 'conflict' || committed.size > 0 && inventory.state !== 'verified') return fail();
        while (pending.length && iterations < options.iterations && !options.signal?.aborted) {
          const selected = pending.slice(0, options.itemsPerIteration);
          const candidate = new Map(committed);
          for (const [id, envelope] of selected) candidate.set(id, envelope);
          const snapshotAt = [...candidate.values()].map(item => item.downloadedAt).sort().at(-1)!;
          const rendered = renderNormalizedBundle([...candidate.values()].map(item => item.ticket), { snapshotAt, by: 'contextory-skill/1' });
          // Record exact download provenance on each source ticket, never infer human verification.
          const markdown = Object.fromEntries(Object.entries(rendered.files).filter(([path]) => path.endsWith('.md')));
          for (const record of rendered.tickets) {
            const envelope = candidate.get(ticketId(record.identity))!;
            const concept = parseConcept(markdown[record.outputPath]!);
            Object.assign(concept.metadata.x_contextory as object, { download_revision: envelope.revision, downloaded_at: envelope.downloadedAt });
            markdown[record.outputPath] = serializeConcept(concept);
          }
          const files = addPortableArchive(markdown);
          parsePortablePack(files);
          const written = writer.write(files, { records: [], exportedAt: new Date().toISOString() });
          if (written.status === 'conflict' || !written.receipt) return fail();
          // Read back exact, manifest-owned bytes and validate the complete linked pack.
          const captured = writer.captureVerified(Object.keys(files));
          if (canonicalJson(captured) !== canonicalJson(files)) return fail();
          parsePortablePack(captured);
          options.fault?.('after-output');
          const next: ConversionState = { ...state, sources: { ...state.sources } };
          for (const [id, envelope] of selected) {
            const fingerprint = envelopeFingerprint(envelope);
            const sourcePath = convertedSourcePath(root, id, fingerprint);
            safeDirectory(dirname(sourcePath));
            if (exists(sourcePath)) readArchive(root, id, fingerprint);
            else durableReplace(sourcePath, `${canonicalJson({ ...envelope, conversion: { ...envelope.conversion, status: 'converted' } })}\n`, 'checkpoint');
            readArchive(root, id, fingerprint);
            next.sources[id] = fingerprint;
          }
          options.fault?.('after-archive');
          durableReplace(statePath, `${canonicalJson(next)}\n`, 'checkpoint');
          const saved = readState(statePath, binding, output);
          if (!saved || canonicalJson(saved) !== canonicalJson(next)) return fail();
          state = saved;
          options.fault?.('after-receipt');
          for (const [id, envelope] of selected) {
            // Recheck source, retained copy and output immediately before removing only this revision.
            const path = ticketPath(root, options.config, id);
            if (exists(path)) {
              if (envelopeFingerprint(readEnvelope(path)) !== envelopeFingerprint(envelope)) return fail();
              readArchive(root, id, state.sources[id]!);
              writer.captureVerified(Object.keys(files));
              options.fault?.('before-remove');
              assertSafePath(path, 'file');
              if (envelopeFingerprint(readEnvelope(path)) !== envelopeFingerprint(envelope)) return fail();
              unlinkSync(path); syncDirectory(dirname(path));
              options.fault?.('after-remove');
            }
            committed.set(id, readArchive(root, id, state.sources[id]!));
            converted++;
          }
          pending.splice(0, selected.length); iterations++;
          options.onIteration?.(result(pending.length));
        }
        return result(pending.length);
      } finally { outputLock.close(); }
    });
  } finally { runLock.close(); }
}
