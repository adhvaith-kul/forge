import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled locally (no network fetch): Geist for the interface, chat and documents; Geist Mono for code.
import '@fontsource-variable/geist/wght.css';
import '@fontsource-variable/geist-mono/wght.css';
import './styles/palettes.css';
import './styles/tokens.css';
import './styles/base.css';
import './ui/ui.css';
import './styles/app.css';
import './styles/shell.css';
import './styles/define.css';
import './styles/plan.css';
import './styles/build.css';
import './styles/design.css';
import './styles/run.css';
import { App } from './App.tsx';
import { initAppearance } from './theme.ts';

// The colour scheme is applied before the first paint of the app, so it never flashes the default.
initAppearance();
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
