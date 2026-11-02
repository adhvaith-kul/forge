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

/**
 * One reason a change is not eligible, with a stable code. An owner's approval records the codes it was shown, so a
 * later re-check can tell an overridden reason from a new one (§8 O4). Codes with a subject carry it after a colon.
 */
export interface MergeReason { code: string; text: string }

export const DEFAULT_PROTECTED_GLOBS = [
  'migrations/', '**/migrations/**', '**/auth/**', '**/payments/**', 'infra/', '.github/', '**/*.tf',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum',
  'requirements*.txt', 'pyproject.toml', 'poetry.lock', '**/.env*', '**/*secret*',
];

/**
 * How a reviewer key reads in a reason: rule roles (designer, security) and the selected reviewer kinds (gpt, claude,
 * openrouter) by their labels; an unknown key as itself.
 */
export const REVIEWER_LABEL: Record<string, string> = {
  designer: 'Designer', security: 'Security', gpt: 'ChatGPT', claude: 'Claude', openrouter: 'OpenRouter',
};
const reviewerName = (key: string) => (key in REVIEWER_LABEL ? `The ${REVIEWER_LABEL[key]} reviewer` : `Reviewer ${key}`);

/** Every reason this change may not be merged by the CTO (empty = eligible). Under 'owner_approves_all' nothing is eligible. */
export function mergeReasons(i: MergeInput): MergeReason[] {
  const out: MergeReason[] = [];
  const add = (code: string, text: string) => out.push({ code, text });
  if (i.policy === 'owner_approves_all') add('policy_owner', 'Merge policy: the owner approves every merge.');
  if (!i.selectedReviewers.length) add('no_reviewers', 'No reviewers are selected for this project.');
  for (const r of i.selectedReviewers) {
    const v = i.reviews.filter(x => x.reviewer === r).at(-1);
    if (!v) add(`reviewer_missing:${r}`, `${reviewerName(r)} has not reviewed this change.`);
    else if (v.verdict !== 'approve') add(`reviewer_changes:${r}`, `${reviewerName(r)} requested changes.`);
  }
  for (const r of i.reviews) if (r.flagForOwner) add(`reviewer_flag:${r.reviewer}`, `${reviewerName(r.reviewer)} flagged this change for the owner.`);
  if (i.ci === 'failed') add('ci_failed', 'CI failed.');
  else if (i.ci === 'pending') add('ci_pending', 'CI has not finished.');
  else if (i.ci === 'not_configured') add('ci_not_configured', 'No CI/test command is configured for this project.');
  if (!i.cleanApply) add('not_clean', 'The change does not apply cleanly to the base branch.');
  for (const p of i.changedPaths) {
    const hit = matchesAny(p, i.protectedGlobs);
    if (hit) add(`protected:${p}`, `Touches protected path ${p} (rule "${hit}").`);
  }
  if (i.itemNeedsOwner) add('needs_owner', 'The roadmap item is marked "needs owner".');
  return out;
}

/** Whether the CTO may merge this change itself. Under 'owner_approves_all' nothing is eligible. */
export function evaluateMerge(i: MergeInput): MergeDecision {
  const reasons = mergeReasons(i).map(r => r.text);
  return reasons.length ? { eligible: false, reasons } : { eligible: true };
}
