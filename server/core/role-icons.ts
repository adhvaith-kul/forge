// Role icons: the explicit, fixed list of icons a participant can show for its role (docs/DESIGN.md → Participants).
// A participant's `icon` is one of these ids or null (null: the UI shows its initials). The icon is chosen explicitly
// (room defaults, the Designer, presets, the owner's picker); it is never derived from the role title or any other text.
// web/src/roleIcons.ts mirrors this list (test/role-icons.test.ts checks they are equal).
export const ROLE_ICONS = [
  'pm', 'tech-lead', 'designer', 'cto', 'engineer', 'reviewer', 'qa', 'security', 'writer', 'researcher', 'analyst', 'generic',
] as const;
export type RoleIcon = typeof ROLE_ICONS[number];

export const isRoleIcon = (v: unknown): v is RoleIcon => typeof v === 'string' && (ROLE_ICONS as readonly string[]).includes(v);
