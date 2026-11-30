import { useSyncExternalStore } from 'react';

export type ColorMode = 'dark' | 'light';

function read(): ColorMode {
  return document.documentElement.dataset.mode === 'light' ? 'light' : 'dark';
}

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
  return () => observer.disconnect();
}

/** The `data-mode` attribute that App toggles on <html>. */
export function useColorMode(): ColorMode {
  return useSyncExternalStore(subscribe, read);
}
