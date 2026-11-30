import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import { App } from './App.tsx';
import { COMPOSER_STORAGE_KEY, composerDrafts, persistComposerDrafts } from './shell/composerDrafts.ts';
import { OUTGOING_STORAGE_KEY, outgoing } from './shell/outgoing.ts';

try {
  persistComposerDrafts(localStorage);
  outgoing.persist(localStorage);
} catch {
  // storage blocked: drafts and outgoing messages live in memory only
}

// The app's other windows in this browser: drafts as they are typed there, messages as they are sent.
window.addEventListener('storage', (e) => {
  if (e.newValue === null) return;
  if (e.key === COMPOSER_STORAGE_KEY) composerDrafts.follow(e.newValue);
  else if (e.key === OUTGOING_STORAGE_KEY) outgoing.follow();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
