import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import { App } from './App.tsx';
import { composerDrafts } from './shell/composerDrafts.ts';
import { outgoing } from './shell/outgoing.ts';

try {
  composerDrafts.persist(localStorage);
  outgoing.persist(localStorage);
} catch {
  // storage blocked: drafts and outgoing messages live in memory only
}

// The app's other windows in this browser: drafts as they are typed there, messages as they are sent.
window.addEventListener('storage', (e) => {
  // Null: all of it was cleared, which is no window's doing.
  if (e.key === null) return;
  composerDrafts.follow(e.key, e.newValue);
  outgoing.follow(e.key, e.newValue);
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
