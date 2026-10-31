// Appearance settings' types (pure: no fonts, styles or React), shared by theme.ts and the web types.
import type { DocFontId, FontChoice, UiFontId } from './fonts.ts';

export type Palette = 'tokyonight' | 'kanagawa' | 'catppuccin';
export type ModePref = 'system' | 'light' | 'dark';
export type TextSize = 90 | 100 | 110 | 120;
export type LineSpacing = 'tight' | 'normal' | 'relaxed';
export type Density = 'grid' | 'compact' | 'comfortable';
export type MotionPref = 'system' | 'reduce' | 'full';
export interface Appearance {
  palette: Palette; mode: ModePref;
  uiFont: FontChoice<UiFontId>; docFont: FontChoice<DocFontId>;
  textSize: TextSize; lineSpacing: LineSpacing; density: Density; motion: MotionPref;
}
