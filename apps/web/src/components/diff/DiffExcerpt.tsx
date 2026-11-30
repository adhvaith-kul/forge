import { useMemo } from 'react';
import { FileDiff } from '@pierre/diffs/react';
import { diffWrap, usePref } from '../../pr/prefs.ts';
import { useColorMode } from '../useColorMode.ts';
import { baseDiffOptions, readPatch } from './diffOptions.ts';

/** Some hunks of one file, drawn as in Code. `cacheKey` names their content. */
export function DiffExcerpt({ path, patch, cacheKey }: { path: string; patch: string; cacheKey: string }) {
  const mode = useColorMode();
  const wrap = usePref(diffWrap) === 'on';
  const meta = useMemo(() => readPatch(path, patch, cacheKey), [path, patch, cacheKey]);
  const options = useMemo(() => ({ ...baseDiffOptions(mode, 'unified', wrap), disableFileHeader: true }), [mode, wrap]);
  return meta && <FileDiff fileDiff={meta} options={options} />;
}
