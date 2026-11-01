// Interface icons by role ("inbox", "send"), drawn by the product icon theme (Settings › Themes; tables in icons.ts):
// Lucide at a 1.75 stroke (the default) or VS Code's Codicons (filled 16px glyphs). Every call site names a role, so the
// theme changes every icon at once. Decorative unless `label` is given. An unknown name draws an empty square.
import { BookOpen, Bot, ChartLine, ClipboardList, CodeXml, Compass, Eye, FlaskConical, PenLine, PenTool, ShieldCheck, Wrench, type LucideIcon } from 'lucide-react';
import type { RoleIcon } from '../roleIcons.ts';
import { useAppearance } from '../theme.ts';
import { CODICON, LUCIDE, type IconRole } from './icons.ts';
import { CODICON_PATHS } from './codiconPaths.ts';

export type IconName = IconRole;

export function Icon({ name, size = 16, label }: { name: IconName | string; size?: number; label?: string }) {
  const theme = useAppearance().productIcons;
  const a11y = label ? { role: 'img' as const, 'aria-label': label } : { 'aria-hidden': true as const };
  const role = name as IconRole;
  const codicon = theme === 'codicons' ? CODICON[role] : undefined;
  if (codicon) {
    const c = CODICON_PATHS[codicon];
    return (
      <svg className="codicon" width={size} height={size} viewBox={`0 0 ${c.box} ${c.box}`} fill="currentColor" {...a11y}>
        {c.paths.map((p, i) => <path key={i} d={p.d} fillRule={p.evenodd ? 'evenodd' : undefined} clipRule={p.evenodd ? 'evenodd' : undefined} />)}
      </svg>
    );
  }
  const Glyph = LUCIDE[role];
  if (!Glyph) return <svg width={size} height={size} viewBox="0 0 24 24" {...a11y} />;
  return <Glyph size={size} strokeWidth={1.75} absoluteStrokeWidth={false} {...a11y} />;
}

/**
 * Role icons (web/src/roleIcons.ts → Lucide): one explicit entry per id; RoleMark draws them. Where a role also appears
 * in the org chart (designer, reviewer, QA, security, writer, engineer = worker) it uses the same glyph. Role marks are
 * the agents' own marks (like a file icon), so they stay Lucide under every product icon theme.
 */
export const ROLE_GLYPHS: Record<RoleIcon, LucideIcon> = {
  pm: ClipboardList,
  'tech-lead': CodeXml,
  designer: PenTool,
  cto: Compass,
  engineer: Wrench,
  reviewer: Eye,
  qa: FlaskConical,
  security: ShieldCheck,
  writer: PenLine,
  researcher: BookOpen,
  analyst: ChartLine,
  generic: Bot,
};

export function RoleGlyph({ icon, size }: { icon: RoleIcon; size: number }) {
  const Glyph = ROLE_GLYPHS[icon];
  return Glyph ? <Glyph size={size} strokeWidth={2} aria-hidden={true} /> : null;
}
