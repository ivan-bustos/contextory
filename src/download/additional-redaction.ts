import { findPhoneNumbersInText } from 'libphonenumber-js/max';
import { createRedactor } from 'redactive';
import { creditCardDetector } from 'redactive/detectors';
import type { Detector } from 'redactive';

export const REDACTED = '[redacted]';
export const MAX_REDACTION_TEXT = 1_000_000;

// Match a label immediately before the value, including common Markdown wrappers.
// Never infer that a bare numeric identifier is a phone, card or cédula.
const phoneLabel = /(?:^|[^\p{L}\p{N}_])(?:phone(?:[ \t]+number)?|telephone|tel[eé]fono|tel\.?|celular|mobile(?:[ \t]+number)?|m[oó]vil|whatsapp|call|llamar|llame)(?:[ \t]+(?:at|al|a))?[*_` \t]*[:=]?[*_` \t]*$/iu;
const cardLabel = /(?:^|[^\p{L}\p{N}_])(?:credit[ \t]+card(?:[ \t]+number)?|card[ \t]+number|tarjeta(?:[ \t]+de[ \t]+cr[eé]dito)?)(?:[ \t]+(?:nro\.?|n[uú]mero))?[*_` \t]*[:=]?[*_` \t]*$/iu;
const cedulaLabel = /(?:^|[^\p{L}\p{N}_])c[eé]dula(?:[ \t]+de[ \t]+ciudadan[ií]a)?(?:[ \t]+(?:no(?:\\?\.)?|nro(?:\\?\.)?|n(?:\\?\.|[º°])|n[uú]mero))?[*_` \t]*[:=]?(?:\\?#|[*_` \t])*$/iu;
const labeled = (input: string, start: number, label: RegExp): boolean => label.test(input.slice(Math.max(0, start - 96), start));

const phone: Detector = {
  name: 'labeled-phone',
  *detect(input) {
    if (!/(?:phone|tel|celular|mobile(?:[ \t]+number)?|m[oó]vil|whatsapp|call|llam)/iu.test(input)) return;
    for (const match of findPhoneNumbersInText(input, 'CO')) {
      if (labeled(input, match.startsAt, phoneLabel) && match.number.isValid()) {
        yield { start: match.startsAt, end: match.endsAt, confidence: 'high' };
      }
    }
  },
};
const card: Detector = {
  name: 'labeled-payment-card',
  *detect(input) {
    if (!/(?:card|tarjeta)/iu.test(input)) return;
    for (const match of creditCardDetector.detect(input)) {
      if (labeled(input, match.start, cardLabel)) yield match;
    }
  },
};
const cedula: Detector = {
  name: 'labeled-colombian-id',
  *detect(input) {
    if (!/c[eé]dula/iu.test(input)) return;
    // Jira ADF escapes punctuation in Markdown. Include the escape characters
    // in the matched span rather than unescaping or rewriting surrounding prose.
    for (const match of input.matchAll(/(?<![\p{L}\p{N}.\\])(?:\d{1,3}(?:\\?\.\d{3}){1,3}|\d{5,12})(?![\p{L}\p{N}]|\\?\.\d)/gu)) {
      if (labeled(input, match.index, cedulaLabel)) {
        yield { start: match.index, end: match.index + match[0].length, confidence: 'high' };
      }
    }
  },
};

const redact = createRedactor({
  // Keep the core's existing Basic/Bearer/password matching and prose exceptions.
  detectors: ['openai-api-key', 'anthropic-api-key', 'stripe-secret-key', 'jwt', 'aws-access-key', phone, card, cedula],
  replacement: REDACTED,
  codegen: false,
  limits: { stringLength: MAX_REDACTION_TEXT },
  onLimit: 'throw',
});

export function redactAdditional(text: string): string {
  return redact.text(text);
}
