// Role icons: mirrors server/core/role-icons.ts (test/role-icons.test.ts checks the lists are equal). A participant's
// `icon` is one of these ids or null (initials); it is chosen explicitly, never derived from the role title.
export const ROLE_ICONS = [
  'pm', 'tech-lead', 'designer', 'cto', 'engineer', 'reviewer', 'qa', 'security', 'writer', 'researcher', 'analyst', 'generic',
] as const;
export type RoleIcon = typeof ROLE_ICONS[number];

/** Each icon's name in the picker (its accessible label). */
export const ROLE_ICON_LABEL: Record<RoleIcon, string> = {
  pm: 'Product manager', 'tech-lead': 'Technical lead', designer: 'Designer', cto: 'CTO', engineer: 'Engineer',
  reviewer: 'Reviewer', qa: 'QA', security: 'Security', writer: 'Writer', researcher: 'Researcher', analyst: 'Analyst',
  generic: 'Agent',
};
