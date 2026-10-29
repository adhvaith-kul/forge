// Merge eligibility (docs/ORCHESTRATOR.md §6 item 5). Pure: explicit checks only, no size limit, no scoring.
import { matchesAny } from './glob.ts';

export type MergePolicy = 'owner_approves_all' | 'cto_merges_eligible';

export interface ReviewVerdict { reviewer: string; verdict: 'approve' | 'request_changes'; flagForOwner?: boolean }

export interface MergeInput {
  policy: MergePolicy;
  /** Reviewers the owner selected for the project; all must have approved. */
  selectedReviewers: string[];
  reviews: ReviewVerdict[];
  ci: 'passed' | 'failed' | 'pending' | 'not_configured';
  cleanApply: boolean;
  changedPaths: string[];
  protectedGlobs: string[];
  /** The roadmap item is marked "needs owner". */
  itemNeedsOwner: boolean;
}

export type MergeDecision = { eligible: true } | { eligible: false; reasons: string[] };

export const DEFAULT_PROTECTED_GLOBS = [
  'migrations/', '**/migrations/**', '**/auth/**', '**/payments/**', 'infra/', '.github/', '**/*.tf',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum',
  'requirements*.txt', 'pyproject.toml', 'poetry.lock', '**/.env*', '**/*secret*',
];

/** Whether the CTO may merge this change itself. Under 'owner_approves_all' nothing is eligible. */
export function evaluateMerge(i: MergeInput): MergeDecision {
  const reasons: string[] = [];
  if (i.policy === 'owner_approves_all') reasons.push('Merge policy: the owner approves every merge.');
  if (!i.selectedReviewers.length) reasons.push('No reviewers are selected for this project.');
  for (const r of i.selectedReviewers) {
    const v = i.reviews.filter(x => x.reviewer === r).at(-1);
    if (!v) reasons.push(`Reviewer ${r} has not reviewed this change.`);
    else if (v.verdict !== 'approve') reasons.push(`Reviewer ${r} requested changes.`);
  }
  for (const r of i.reviews) if (r.flagForOwner) reasons.push(`Reviewer ${r.reviewer} flagged this change for the owner.`);
  if (i.ci === 'failed') reasons.push('CI failed.');
  else if (i.ci === 'pending') reasons.push('CI has not finished.');
  else if (i.ci === 'not_configured') reasons.push('No CI/test command is configured for this project.');
  if (!i.cleanApply) reasons.push('The change does not apply cleanly to the base branch.');
  for (const p of i.changedPaths) {
    const hit = matchesAny(p, i.protectedGlobs);
    if (hit) reasons.push(`Touches protected path ${p} (rule "${hit}").`);
  }
  if (i.itemNeedsOwner) reasons.push('The roadmap item is marked "needs owner".');
  return reasons.length ? { eligible: false, reasons } : { eligible: true };
}
