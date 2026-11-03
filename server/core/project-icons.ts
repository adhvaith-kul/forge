// Project icons (docs/DESIGN.md → Project icons): the explicit, fixed lists a project's `icon` and `color` come from, in
// the picker's order. Every project starts as a folder in the neutral colour; only the owner's choice changes that. The
// icon is never derived from the project's name or contents. web/src/projectIcons.ts mirrors both lists
// (test/project-icons.test.ts checks they are equal).
export const PROJECT_ICONS = [
  'folder', 'briefcase', 'rocket', 'code', 'terminal', 'database', 'globe', 'smartphone',
  'book', 'graduation-cap', 'lightbulb', 'flask', 'chart', 'target', 'flag', 'calendar',
  'message', 'users', 'heart', 'star', 'sparkles', 'zap', 'shield', 'lock',
  'home', 'building', 'shopping-cart', 'wallet', 'utensils', 'coffee', 'leaf', 'sun',
  'music', 'camera', 'film', 'palette', 'pen', 'gamepad', 'dumbbell', 'plane',
] as const;
export type ProjectIcon = typeof PROJECT_ICONS[number];

/** Icon colours: neutral (ink-2, the default) and seven hues generated per mode in web/tools/palettes.mjs (≥ 3:1). */
export const PROJECT_COLORS = ['neutral', 'blue', 'indigo', 'teal', 'purple', 'pink', 'orange', 'brown'] as const;
export type ProjectColor = typeof PROJECT_COLORS[number];

export const DEFAULT_PROJECT_ICON: ProjectIcon = 'folder';
export const DEFAULT_PROJECT_COLOR: ProjectColor = 'neutral';

export const isProjectIcon = (v: unknown): v is ProjectIcon => typeof v === 'string' && (PROJECT_ICONS as readonly string[]).includes(v);
export const isProjectColor = (v: unknown): v is ProjectColor => typeof v === 'string' && (PROJECT_COLORS as readonly string[]).includes(v);
