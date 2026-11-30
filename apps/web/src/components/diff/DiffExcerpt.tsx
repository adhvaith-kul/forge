import { useMemo } from 'react';
import { FileDiff } from '@pierre/diffs/react';
import type { TaskDiffFile } from '../../api.ts';
import { diffWrap, usePref } from '../../pr/prefs.ts';
import { useColorMode } from '../useColorMode.ts';
import { baseDiffOptions } from './diffOptions.ts';
import { readPatch } from './readDiff.ts';

/** Some hunks of one file, drawn as in Code. `cacheKey` names their content. */
export function DiffExcerpt({ file, patch, cacheKey }: { file: TaskDiffFile; patch: string; cacheKey: string }) {
  const mode = useColorMode();
  const wrap = usePref(diffWrap) === 'on';
  const meta = useMemo(() => readPatch(file, patch, cacheKey), [file, patch, cacheKey]);
  const options = useMemo(() => ({ ...baseDiffOptions(mode, 'unified', wrap), disableFileHeader: true }), [mode, wrap]);
  return <FileDiff fileDiff={meta} options={options} />;
}
