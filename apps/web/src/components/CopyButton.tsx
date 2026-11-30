import { useEffect, useRef, useState } from 'react';
import { Check, Copy, TriangleAlert } from 'lucide-react';
import { Button, Tooltip, cn } from './ui/index.ts';

/** Icon button that copies `text` and shows for a moment whether that worked. `label` names what is copied. */
export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let done: 'copied' | 'failed' = 'copied';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      done = 'failed';
    }
    clearTimeout(timer.current);
    setResult(done);
    timer.current = setTimeout(() => setResult(null), 1500);
  }

  return (
    <Tooltip label={result === 'copied' ? 'Copied' : result === 'failed' ? 'Couldn’t copy' : 'Copy'}>
      <Button variant="ghost" size="icon-sm" className={cn('h-6 w-6', className)} aria-label={label} onClick={() => void copy()}>
        {result === 'copied' ? <Check /> : result === 'failed' ? <TriangleAlert /> : <Copy />}
      </Button>
    </Tooltip>
  );
}
