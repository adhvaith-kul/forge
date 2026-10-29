// Appearance submenu (⋯ menu and project menu): colour scheme and light/dark mode. Changes apply at once and persist.
import { MODES, PALETTES, setAppearance, useAppearance } from '../theme.ts';
import { MenuGroup, MenuItemRadio, MenuSeparator, Submenu } from '../ui/index.ts';

export function AppearanceSubmenu() {
  const a = useAppearance();
  const palette = PALETTES.find(p => p.id === a.palette)!;
  return (
    <Submenu label="Appearance" value={palette.label}>
      <MenuGroup label="Colour scheme">
        {PALETTES.map(p => (
          <MenuItemRadio key={p.id} keepOpen checked={p.id === a.palette} secondary={`${p.dark} · ${p.light}`}
            onSelect={() => setAppearance({ palette: p.id })}>{p.label}</MenuItemRadio>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuGroup label="Mode">
        {MODES.map(m => (
          <MenuItemRadio key={m.id} keepOpen checked={m.id === a.mode} onSelect={() => setAppearance({ mode: m.id })}>{m.label}</MenuItemRadio>
        ))}
      </MenuGroup>
    </Submenu>
  );
}
