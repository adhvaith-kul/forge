// Appearance settings' types (pure: no fonts, styles or React), shared by theme.ts and the web types.
import type { FontChoice, UiFontId } from './fonts.ts';

export type ModePref = 'system' | 'light' | 'dark';
export type TextSize = 90 | 100 | 110 | 120;
export type LineSpacing = 'tight' | 'normal' | 'relaxed';
export type Density = 'compact' | 'comfortable';
export type MotionPref = 'system' | 'reduce' | 'full';
/** Settings › Themes (VS Code's themes): the file icon theme draws the project's things, the product icon theme the UI. */
export type FileIconTheme = 'assembly-line' | 'minimal';
export type ProductIconTheme = 'lucide' | 'codicons';
export interface Appearance {
  /** The colour theme: the palette's light or dark mode, or follow the system. */
  mode: ModePref;
  fileIcons: FileIconTheme;
  productIcons: ProductIconTheme;
  uiFont: FontChoice<UiFontId>;
  textSize: TextSize; lineSpacing: LineSpacing; density: Density; motion: MotionPref;
}
