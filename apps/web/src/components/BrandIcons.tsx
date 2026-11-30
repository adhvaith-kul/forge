import { useId, type ReactNode } from 'react';
import {
  Bot,
  CircleUser,
  Cog,
  File,
  FileCode2,
  FileJson,
  FileText,
  FlaskConical,
  Palette,
} from 'lucide-react';
import type { ModelFamily, ProjectSettings, ProviderKind } from '#shared';
import { cn } from './ui/index.ts';

// ---------------------------------------------------------------------------
// Model-family marks (original geometric marks, sized on a 16px grid)
// ---------------------------------------------------------------------------

type IconProps = { className?: string; title?: string };

function Svg({ className, title, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={cn('size-4 shrink-0', className)}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {title && <title>{title}</title>}
      {children}
    </svg>
  );
}

const CLAUDE_RAYS = Array.from({ length: 12 }, (_, i) => {
  const a = (i * Math.PI) / 6 + Math.PI / 12;
  const outer = i % 2 === 0 ? 7 : 5.6;
  return {
    x1: 8 + Math.cos(a) * 1.9,
    y1: 8 + Math.sin(a) * 1.9,
    x2: 8 + Math.cos(a) * outer,
    y2: 8 + Math.sin(a) * outer,
  };
});

/** Warm coral starburst. */
export function ClaudeMark(props: IconProps) {
  return (
    <Svg {...props}>
      <g stroke="#d97757" strokeWidth="1.55" strokeLinecap="round">
        {CLAUDE_RAYS.map((r, i) => (
          <line key={i} x1={r.x1} y1={r.y1} x2={r.x2} y2={r.y2} />
        ))}
      </g>
    </Svg>
  );
}

/** Emerald interlaced knot (three rotated loops). */
export function CodexMark(props: IconProps) {
  return (
    <Svg {...props}>
      <g fill="none" stroke="#10a37f" strokeWidth="1.35">
        <ellipse cx="8" cy="8" rx="6.3" ry="2.7" />
        <ellipse cx="8" cy="8" rx="6.3" ry="2.7" transform="rotate(60 8 8)" />
        <ellipse cx="8" cy="8" rx="6.3" ry="2.7" transform="rotate(120 8 8)" />
      </g>
    </Svg>
  );
}

/** Blue → violet four-point star. */
export function GeminiMark(props: IconProps) {
  const id = useId();
  return (
    <Svg {...props}>
      <defs>
        <linearGradient id={id} x1="2" y1="14" x2="14" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#4f8df5" />
          <stop offset="1" stopColor="#a874f0" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${id})`}
        d="M8 0.8c.55 3.9 3.1 6.65 7.2 7.2-4.1.55-6.65 3.3-7.2 7.2C7.45 11.3 4.9 8.55.8 8 4.9 7.45 7.45 4.7 8 .8Z"
      />
    </Svg>
  );
}

/** Neutral terminal prompt in a rounded frame. */
export function OpenCodeMark(props: IconProps) {
  return (
    <Svg {...props}>
      <g fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" className="text-[var(--ink-2)]">
        <rect x="1.4" y="2.4" width="13.2" height="11.2" rx="2.4" />
        <path d="m4.6 6.2 2 1.8-2 1.8M8.4 10.2h3" />
      </g>
    </Svg>
  );
}

/** Muted flask for the offline simulator. */
export function SimulatorMark({ className, title }: IconProps) {
  return <FlaskConical aria-label={title} aria-hidden={title ? undefined : true} className={cn('size-4 shrink-0 text-[var(--ink-3)]', className)} />;
}

export const FAMILY_LABEL: Record<ModelFamily, string> = {
  claude: 'Claude',
  openai: 'Codex',
  gemini: 'Gemini',
  open: 'OpenCode',
  fake: 'Simulator',
};

/** Explicit provider → model-family map (mirrors the server's provider registry). */
export const PROVIDER_FAMILY: Record<ProviderKind, ModelFamily> = {
  'claude-acp': 'claude',
  'codex-acp': 'openai',
  'antigravity-acp': 'gemini',
  'opencode-acp': 'open',
  'pi-anthropic': 'claude',
  'pi-openai': 'openai',
  'pi-google': 'gemini',
  'pi-openrouter': 'open',
  fake: 'fake',
};

const FAMILIES = new Set<string>(['claude', 'openai', 'gemini', 'open', 'fake']);
const PROVIDERS = new Set<string>(Object.keys(PROVIDER_FAMILY));

export function isFamily(value: string | null | undefined): value is ModelFamily {
  return value !== null && value !== undefined && FAMILIES.has(value);
}

/** Family for a provider id; null when the id is not a known provider. */
export function familyOfProvider(provider: string | null | undefined): ModelFamily | null {
  return provider && PROVIDERS.has(provider) ? PROVIDER_FAMILY[provider as ProviderKind] : null;
}

export function FamilyIcon({ family, className, title }: { family: ModelFamily; className?: string; title?: string }) {
  switch (family) {
    case 'claude':
      return <ClaudeMark className={className} title={title} />;
    case 'openai':
      return <CodexMark className={className} title={title} />;
    case 'gemini':
      return <GeminiMark className={className} title={title} />;
    case 'open':
      return <OpenCodeMark className={className} title={title} />;
    case 'fake':
      return <SimulatorMark className={className} title={title} />;
  }
}

// ---------------------------------------------------------------------------
// Actors: raw ids (`agent:reviewer:openai`, `human:local`) → human labels
// ---------------------------------------------------------------------------

export type ActorRole = 'pm' | 'architect' | 'designer' | 'orchestrator' | 'worker' | 'reviewer';

const ROLE_LABEL: Record<ActorRole, string> = {
  pm: 'Product Lead',
  architect: 'Architect',
  designer: 'Designer',
  orchestrator: 'Orchestrator',
  worker: 'Worker',
  reviewer: 'Reviewer',
};

const ROLES = new Set<string>(Object.keys(ROLE_LABEL));

/** Exact role display names some records store instead of an id (e.g. `Architect`). */
const ROLE_BY_LABEL = new Map<string, ActorRole>([
  ['Product Lead', 'pm'],
  ['Product Manager', 'pm'],
  ['Architect', 'architect'],
  ['Designer', 'designer'],
  ['Orchestrator', 'orchestrator'],
  ['Worker', 'worker'],
  ['Reviewer', 'reviewer'],
]);

export interface FormattedActor {
  label: string;
  kind: 'human' | 'agent' | 'system' | 'other';
  role: ActorRole | null;
  /** Model family when the id names one (e.g. `agent:reviewer:openai`). */
  family: ModelFamily | null;
}

/**
 * Explicit rules for actor ids:
 * - `human:local` → Founder; `human:<name>` → `<name>`
 * - `system` → System
 * - `agent:<role>` → role label (unknown roles: `_`/`-` shown as spaces, e.g. `second_opinion` → Second opinion);
 *   `agent:<role>:<family>` → `<Family> <Role>` (e.g. Codex Reviewer);
 *   any other third segment (a task id) is dropped.
 * - An exact role display name (`Architect`) is that role.
 * - Anything else is already a display name and is shown as given.
 */
export function formatActor(raw: string): FormattedActor {
  if (raw === 'system') return { label: 'System', kind: 'system', role: null, family: null };
  const parts = raw.split(':');
  if (parts[0] === 'human' && parts.length >= 2) {
    const who = parts.slice(1).join(':');
    return { label: who === 'local' ? 'Founder' : who, kind: 'human', role: null, family: null };
  }
  if (parts[0] === 'agent' && parts.length >= 2) {
    const roleRaw = parts[1] ?? '';
    const role = ROLES.has(roleRaw) ? (roleRaw as ActorRole) : null;
    const spaced = roleRaw.replace(/[_-]+/g, ' ');
    const roleLabel = role ? ROLE_LABEL[role] : spaced.charAt(0).toUpperCase() + spaced.slice(1);
    const qualifier = parts[2];
    if (isFamily(qualifier)) {
      return { label: `${FAMILY_LABEL[qualifier]} ${roleLabel}`, kind: 'agent', role, family: qualifier };
    }
    return { label: roleLabel, kind: 'agent', role, family: null };
  }
  const named = ROLE_BY_LABEL.get(raw);
  if (named) return { label: ROLE_LABEL[named], kind: 'agent', role: named, family: null };
  return { label: raw, kind: 'other', role: null, family: null };
}

/**
 * Resolve the family that runs an actor: the id's own family first, then the project's
 * role assignment; a role left on Default runs on the offline simulator.
 */
export function actorFamily(actor: FormattedActor, roles?: ProjectSettings['roles']): ModelFamily | null {
  if (actor.family) return actor.family;
  if (actor.kind !== 'agent' || !actor.role) return null;
  const cfg = roles?.[actor.role];
  return cfg ? PROVIDER_FAMILY[cfg.provider] : 'fake';
}

export function ActorIcon({
  actor,
  family,
  className,
}: {
  actor: FormattedActor;
  family: ModelFamily | null;
  className?: string;
}) {
  if (family) return <FamilyIcon family={family} className={className} />;
  const cls = cn('size-4 shrink-0 text-[var(--ink-3)]', className);
  if (actor.kind === 'human') return <CircleUser className={cls} aria-hidden />;
  if (actor.kind === 'system') return <Cog className={cls} aria-hidden />;
  return <Bot className={cls} aria-hidden />;
}

/** Icon + human label for any actor id. */
export function ActorLabel({
  raw,
  roles,
  family: familyOverride,
  className,
  iconClassName,
}: {
  raw: string;
  roles?: ProjectSettings['roles'];
  /** Explicit family from richer data (e.g. the linked task's reviewer). */
  family?: ModelFamily | null;
  className?: string;
  iconClassName?: string;
}) {
  const actor = formatActor(raw);
  const family = familyOverride ?? actorFamily(actor, roles);
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
      <ActorIcon actor={actor} family={family} className={cn('size-3.5', iconClassName)} />
      <span className="truncate">{actor.label}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// File-type icons (explicit extension table; test files first)
// ---------------------------------------------------------------------------

type FileKind = 'test' | 'ts' | 'js' | 'md' | 'json' | 'css' | 'other';

const EXT_KIND: Record<string, FileKind> = {
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  md: 'md',
  mdx: 'md',
  json: 'json',
  css: 'css',
  html: 'css',
};

export function fileKind(path: string): FileKind {
  const name = path.split('/').pop() ?? path;
  const parts = name.split('.');
  if (parts.length >= 3 && (parts.includes('test') || parts.includes('spec'))) return 'test';
  const ext = parts.length > 1 ? (parts.at(-1) ?? '').toLowerCase() : '';
  return EXT_KIND[ext] ?? 'other';
}

const FILE_STYLE: Record<FileKind, { Icon: typeof File; color: string }> = {
  test: { Icon: FlaskConical, color: 'var(--approved)' },
  ts: { Icon: FileCode2, color: 'var(--info)' },
  js: { Icon: FileCode2, color: 'var(--yellow)' },
  md: { Icon: FileText, color: 'var(--cyan)' },
  json: { Icon: FileJson, color: 'var(--draft)' },
  css: { Icon: Palette, color: 'var(--merged)' },
  other: { Icon: File, color: 'var(--ink-3)' },
};

export function FileIcon({ path, className }: { path: string; className?: string }) {
  const { Icon, color } = FILE_STYLE[fileKind(path)];
  return <Icon aria-hidden className={cn('size-3.5 shrink-0', className)} style={{ color }} />;
}

// ---------------------------------------------------------------------------
// Context sessions: `build:orchestrator`, `studio:pm`, `side:pm`, `worker:<taskId>`
// ---------------------------------------------------------------------------

const SESSION_SCOPE: Record<string, string> = {
  build: 'Build',
  studio: 'Studio',
  worker: 'Build',
};

export interface FormattedSession {
  label: string;
  scope: string | null;
  role: ActorRole | null;
  /** Set for `worker:<taskId>` sessions. */
  taskId: string | null;
}

/**
 * Explicit rules: `worker:<taskId>` → Worker (task id kept for lookup); `side:<role>` → Side chat · role label;
 * `<scope>:<role>` → role label with its scope; anything else is shown as given.
 */
export function formatSessionRole(agentRole: string): FormattedSession {
  const [head, ...rest] = agentRole.split(':');
  const tail = rest.join(':');
  if (head === 'worker' && tail) return { label: 'Worker', scope: 'Build', role: 'worker', taskId: tail };
  const role = ROLES.has(tail) ? (tail as ActorRole) : null;
  if (head === 'side' && tail) return { label: `Side chat · ${role ? ROLE_LABEL[role] : tail}`, scope: 'Studio', role, taskId: null };
  if (head && tail && SESSION_SCOPE[head]) {
    return { label: role ? ROLE_LABEL[role] : tail, scope: SESSION_SCOPE[head] ?? null, role, taskId: null };
  }
  return { label: agentRole, scope: null, role: null, taskId: null };
}
