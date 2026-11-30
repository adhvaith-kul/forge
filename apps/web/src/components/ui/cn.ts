/** Join class names, skipping falsy entries. Explicit and dependency-free. */
export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/** The one focus ring every interactive control shares. */
export const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] focus-visible:ring-offset-0';

/** The one text-field treatment shared by Input, Textarea and the Select trigger. */
export const fieldBase =
  'w-full min-w-0 rounded-md border border-[var(--line-strong)] bg-[var(--canvas)] text-[var(--ink)] placeholder:text-[var(--ink-3)] transition-[border-color,box-shadow] duration-150 hover:border-[color-mix(in_oklab,var(--line-strong),var(--ink-3)_35%)] focus-visible:border-[var(--ink-3)] focus-visible:ring-2 focus-visible:ring-[var(--focus)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-[var(--danger)] aria-invalid:focus-visible:ring-[var(--danger)]/25';
