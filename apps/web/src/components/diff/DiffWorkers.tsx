// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/DiffWorkerPoolProvider.tsx
import type { ReactNode } from 'react';
import { WorkerPoolContextProvider } from '@pierre/diffs/react';
import DiffsWorker from '@pierre/diffs/worker/worker.js?worker';
import { DIFF_THEMES } from './diffOptions.ts';

const MAX_WORKERS = 4;

/** Highlights diffs off the main thread. Every diff on screen shares one pool; it ends with the last of them. */
export function DiffWorkers({ children }: { children: ReactNode }) {
  return (
    <WorkerPoolContextProvider
      poolOptions={{
        workerFactory: () => new DiffsWorker(),
        poolSize: Math.max(1, Math.min(MAX_WORKERS, Math.floor((navigator.hardwareConcurrency || 2) / 2))),
        totalASTLRUCacheSize: 120,
      }}
      highlighterOptions={{ theme: DIFF_THEMES }}
    >
      {children}
    </WorkerPoolContextProvider>
  );
}
