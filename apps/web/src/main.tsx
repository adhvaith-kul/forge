import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/app.css';
import { App } from './App.tsx';
import { api } from './api.ts';
import { createAttachmentKeeper } from './shell/attachmentKeeper.ts';
import { openAttachmentSources, type AttachmentSources } from './shell/attachmentSources.ts';
import { composerAttachments } from './shell/composerAttachments.ts';
import { composerDrafts } from './shell/composerDrafts.ts';
import { outgoing } from './shell/outgoing.ts';

/** Where files that are not uploaded yet keep their bytes; none where the browser has no IndexedDB. */
function attachmentSources(): AttachmentSources | undefined {
  try {
    return typeof indexedDB === 'undefined' ? undefined : openAttachmentSources(indexedDB);
  } catch {
    return undefined;
  }
}

try {
  composerDrafts.persist(localStorage);
  // Before the outgoing messages: one that is on its way takes its attachments out of the box.
  composerAttachments.persist(localStorage, attachmentSources());
  outgoing.persist(localStorage);
} catch {
  // storage blocked: drafts, attachments and outgoing messages live in memory only
}

// What this browser holds is kept on the server: now, once a day while the page is open, and when it is back online.
// Each run also deletes the kept bytes of files whose lease is over and that nothing references.
createAttachmentKeeper({
  keep: (ids, signal) => api.keepAttachments(ids, signal),
  held: () => {
    const box = composerAttachments.holding();
    const out = outgoing.holding();
    return {
      ids: [...box.ids, ...out.ids],
      gone: (ids) => {
        box.gone(ids);
        out.gone(ids);
      },
    };
  },
  every: (run, ms) => void setInterval(run, ms),
  online: (run) => window.addEventListener('online', run),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
  collect: () => composerAttachments.collect(),
}).start();

// The app's other windows in this browser: drafts as they are typed there, attachments as they are uploaded there,
// messages as they are sent.
window.addEventListener('storage', (e) => {
  // Null: all of it was cleared, which is no window's doing.
  if (e.key === null) return;
  composerDrafts.follow(e.key, e.newValue);
  composerAttachments.follow(e.key, e.newValue);
  outgoing.follow(e.key, e.newValue);
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
