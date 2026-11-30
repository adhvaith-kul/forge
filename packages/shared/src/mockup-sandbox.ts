// Sandboxed HTML mockup validation and CSP policy (zero external network access).
import { LIMITS } from './assert.ts';

export class MockupValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'MockupValidationError';
  }
}

export const SCREEN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

const DATA_ATTR = /\b(src|href|srcset|poster|data|xlink:href)\s*=\s*(["']?)\s*data:/gi;
const DATA_URL = /url\(\s*(["']?)\s*data:/gi;
const EXTERNAL_REFS = [
  /\b(?:src|href|action|formaction|srcset|poster|data|xlink:href)\s*=\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i,
  /url\(\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i,
  /@import\b/i,
];

export const MOCKUP_FRAME_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-scripts",
].join('; ');

export function validateMockupHtml(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) {
    throw new MockupValidationError('Mockup HTML must be non-empty.');
  }
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > LIMITS.MAX_MOCKUP_BYTES) {
    throw new MockupValidationError(
      `Mockup is ${bytes} bytes (max ${LIMITS.MAX_MOCKUP_BYTES}). Simplify or split into screens.`,
    );
  }
  const cleaned = html.replace(DATA_ATTR, '$1=$2inline-data').replace(DATA_URL, 'url($1inline-data');
  for (const re of EXTERNAL_REFS) {
    const match = re.exec(cleaned);
    if (match) {
      throw new MockupValidationError(
        `Mockup references external resource (${match[0].trim().slice(0, 60)}). Mockups must be self-contained with inline CSS/JS and data: URLs.`,
      );
    }
  }
  return html;
}
