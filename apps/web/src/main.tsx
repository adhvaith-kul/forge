import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import { App } from './App.tsx';
import { persistComposerDrafts } from './shell/composerDrafts.ts';

try {
  persistComposerDrafts(localStorage);
} catch {
  // storage blocked: drafts live in memory only
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
