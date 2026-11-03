// Project icons (docs/DESIGN.md → Project icons): mirrors server/core/project-icons.ts (test/project-icons.test.ts checks
// the lists are equal), with each icon's Lucide glyph and each entry's name for the picker. The icon is the owner's
// choice, like a role mark, so it stays Lucide under every product icon theme. Every project is a folder in neutral until
// the owner picks something else; nothing is derived from the project's name or contents. Pure data (no React).
import {
  Book, Briefcase, Building2, Calendar, Camera, ChartLine, CodeXml, Coffee, Database, Dumbbell, Film, Flag, FlaskConical, Folder,
  Gamepad2, Globe, GraduationCap, Heart, House, Leaf, Lightbulb, Lock, MessageCircle, Music, Palette, Pen, Plane, Rocket, Shield,
  ShoppingCart, Smartphone, Sparkles, SquareTerminal, Star, Sun, Target, Users, Utensils, Wallet, Zap, type LucideIcon,
} from 'lucide-react';

export const PROJECT_ICONS = [
  'folder', 'briefcase', 'rocket', 'code', 'terminal', 'database', 'globe', 'smartphone',
  'book', 'graduation-cap', 'lightbulb', 'flask', 'chart', 'target', 'flag', 'calendar',
  'message', 'users', 'heart', 'star', 'sparkles', 'zap', 'shield', 'lock',
  'home', 'building', 'shopping-cart', 'wallet', 'utensils', 'coffee', 'leaf', 'sun',
  'music', 'camera', 'film', 'palette', 'pen', 'gamepad', 'dumbbell', 'plane',
] as const;
export type ProjectIcon = typeof PROJECT_ICONS[number];

/** neutral is ink-2; every other colour is a generated --proj-<colour> token (web/tools/palettes.mjs, ≥ 3:1 on rows). */
export const PROJECT_COLORS = ['neutral', 'blue', 'indigo', 'teal', 'purple', 'pink', 'orange', 'brown'] as const;
export type ProjectColor = typeof PROJECT_COLORS[number];

export const DEFAULT_PROJECT_ICON: ProjectIcon = 'folder';
export const DEFAULT_PROJECT_COLOR: ProjectColor = 'neutral';

/** Each icon: its Lucide glyph and its name (the picker's accessible label and tooltip). */
export const PROJECT_GLYPHS: Record<ProjectIcon, { glyph: LucideIcon; label: string }> = {
  folder: { glyph: Folder, label: 'Folder' },
  briefcase: { glyph: Briefcase, label: 'Briefcase' },
  rocket: { glyph: Rocket, label: 'Rocket' },
  code: { glyph: CodeXml, label: 'Code' },
  terminal: { glyph: SquareTerminal, label: 'Terminal' },
  database: { glyph: Database, label: 'Database' },
  globe: { glyph: Globe, label: 'Globe' },
  smartphone: { glyph: Smartphone, label: 'Phone' },
  book: { glyph: Book, label: 'Book' },
  'graduation-cap': { glyph: GraduationCap, label: 'Graduation cap' },
  lightbulb: { glyph: Lightbulb, label: 'Light bulb' },
  flask: { glyph: FlaskConical, label: 'Flask' },
  chart: { glyph: ChartLine, label: 'Chart' },
  target: { glyph: Target, label: 'Target' },
  flag: { glyph: Flag, label: 'Flag' },
  calendar: { glyph: Calendar, label: 'Calendar' },
  message: { glyph: MessageCircle, label: 'Speech bubble' },
  users: { glyph: Users, label: 'People' },
  heart: { glyph: Heart, label: 'Heart' },
  star: { glyph: Star, label: 'Star' },
  sparkles: { glyph: Sparkles, label: 'Sparkles' },
  zap: { glyph: Zap, label: 'Lightning' },
  shield: { glyph: Shield, label: 'Shield' },
  lock: { glyph: Lock, label: 'Lock' },
  home: { glyph: House, label: 'House' },
  building: { glyph: Building2, label: 'Building' },
  'shopping-cart': { glyph: ShoppingCart, label: 'Shopping cart' },
  wallet: { glyph: Wallet, label: 'Wallet' },
  utensils: { glyph: Utensils, label: 'Knife and fork' },
  coffee: { glyph: Coffee, label: 'Coffee' },
  leaf: { glyph: Leaf, label: 'Leaf' },
  sun: { glyph: Sun, label: 'Sun' },
  music: { glyph: Music, label: 'Music' },
  camera: { glyph: Camera, label: 'Camera' },
  film: { glyph: Film, label: 'Film' },
  palette: { glyph: Palette, label: 'Palette' },
  pen: { glyph: Pen, label: 'Pen' },
  gamepad: { glyph: Gamepad2, label: 'Game controller' },
  dumbbell: { glyph: Dumbbell, label: 'Dumbbell' },
  plane: { glyph: Plane, label: 'Plane' },
};

export const PROJECT_COLOR_LABEL: Record<ProjectColor, string> = {
  neutral: 'Grey', blue: 'Blue', indigo: 'Indigo', teal: 'Teal', purple: 'Purple', pink: 'Pink', orange: 'Orange', brown: 'Brown',
};

/** Columns of the picker's grid: the colour row and each icon row hold this many (arrow keys move by it vertically). */
export const PICKER_COLUMNS = 8;
