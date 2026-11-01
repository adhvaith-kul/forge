import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled locally (no network fetch): JetBrains Mono for the interface, chat and code; IBM Plex Serif for documents.
import '@fontsource-variable/inter/wght.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-400-italic.css';
import '@fontsource/jetbrains-mono/latin-700.css';
import '@fontsource/ibm-plex-serif/latin-400.css';
import '@fontsource/ibm-plex-serif/latin-400-italic.css';
import '@fontsource/ibm-plex-serif/latin-600.css';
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
import { App } from './App.tsx';
import { initAppearance } from './theme.ts';

// The colour scheme is applied before the first paint of the app, so it never flashes the default.
initAppearance();
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
