// Appearance settings' types (pure: no fonts, styles or React), shared by theme.ts and the web types.
import type { FontChoice, UiFontId } from './fonts.ts';

export type ModePref = 'system' | 'light' | 'dark';
export type TextSize = 90 | 100 | 110 | 120;
export type LineSpacing = 'tight' | 'normal' | 'relaxed';
export type Density = 'compact' | 'comfortable';
export type MotionPref = 'system' | 'reduce' | 'full';
export interface Appearance {
  mode: ModePref;
  uiFont: FontChoice<UiFontId>;
  textSize: TextSize; lineSpacing: LineSpacing; density: Density; motion: MotionPref;
}
