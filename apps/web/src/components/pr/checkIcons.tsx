import { CheckCircle2, CircleDashed, MinusCircle, XCircle, type LucideIcon } from 'lucide-react';
import type { CheckState } from '../../pr/checks.ts';

export const CHECK_STATE: Record<CheckState, { Icon: LucideIcon; color: string; label: string }> = {
  pass: { Icon: CheckCircle2, color: 'var(--approved)', label: 'Passed' },
  fail: { Icon: XCircle, color: 'var(--danger)', label: 'Failed' },
  skip: { Icon: MinusCircle, color: 'var(--ink-3)', label: 'Skipped' },
  pending: { Icon: CircleDashed, color: 'var(--draft)', label: 'Pending' },
};
