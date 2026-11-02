// A file icon (docs/DESIGN.md → Icons, Themes): the icon of one of the project's things, from the one table in
// fileIcons.ts. Its colour is the kind's hue under the "Assembly Line" file icon theme and ink-2 under "Minimal" (CSS on
// data-file-icons, so switching the theme repaints without a render). Decorative unless `label` is given.
import { FILE_ICONS, type FileIconKind } from '../fileIcons.ts';
import { cx } from './Button.tsx';

export function FileIcon({ kind, size = 16, label, className }: { kind: FileIconKind; size?: number; label?: string; className?: string }) {
  const d = FILE_ICONS[kind];
  const Glyph = d.glyph;
  const a11y = label ? { role: 'img' as const, 'aria-label': label } : { 'aria-hidden': true as const };
  return <Glyph className={cx('fi', `fi-${d.hue}`, className)} size={size} strokeWidth={1.75} {...a11y} />;
}
