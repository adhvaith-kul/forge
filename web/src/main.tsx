import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled locally (no network fetch): IBM Plex Sans for UI and chat, Serif for documents, Mono for code.
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-400-italic.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-serif/latin-400.css';
import '@fontsource/ibm-plex-serif/latin-400-italic.css';
import '@fontsource/ibm-plex-serif/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import './styles/tokens.css';
import './styles/base.css';
import './ui/ui.css';
import './styles/app.css';
import { App } from './App.tsx';
import { loadTermTheme, termTheme } from './termPreview.ts';

const render = () => createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
// Dev-only preview of the terminal-aesthetic proposal; the default UI is unchanged without ?theme=.
const theme = termTheme();
if (theme) void loadTermTheme(theme).finally(render); else render();
