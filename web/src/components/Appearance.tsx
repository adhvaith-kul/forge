// Appearance submenu (⋯ menu and project menu): light or dark mode. Changes apply at once and persist.
import { MODES, setAppearance, useAppearance } from '../theme.ts';
import { MenuGroup, MenuItemRadio, Submenu } from '../ui/index.ts';

export function AppearanceSubmenu() {
  const a = useAppearance();
  const mode = MODES.find(m => m.id === a.mode)!;
  return (
    <Submenu label="Appearance" value={mode.label}>
      <MenuGroup label="Mode">
        {MODES.map(m => (
          <MenuItemRadio key={m.id} keepOpen checked={m.id === a.mode} onSelect={() => setAppearance({ mode: m.id })}>{m.label}</MenuItemRadio>
        ))}
      </MenuGroup>
    </Submenu>
  );
}
