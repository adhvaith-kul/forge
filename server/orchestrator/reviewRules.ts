// Extra reviewers by explicit rule (docs/ORCHESTRATOR.md §3.7a). The owner selects the reviewers every output needs; a
// rule adds a required reviewer with its own role, contract and context when an explicit condition on the ticket holds.
// No inference: each rule's condition reads one recorded field. S3 adds the designer (UI items); S4 adds more roles.
import type { Item as RoadmapItem } from '../core/roadmap.ts';
import type { OrchSettings, ReviewerSetting } from './settings.ts';

export type ReviewRole = 'designer';

export interface RuleReviewer extends ReviewerSetting { role: ReviewRole }

export interface ReviewRule {
  id: string;
  /** How the reviewer appears in the org chart, merge card and findings. */
  label: string;
  role: ReviewRole;
  /** The condition, stated in words for the docs and the UI. */
  condition: string;
  /** The explicit condition itself. */
  when: (c: { item: RoadmapItem | undefined }) => boolean;
  reviewer: (s: OrchSettings) => RuleReviewer;
}

export const REVIEW_RULES: ReviewRule[] = [
  {
    id: 'designer-ui',
    label: 'Designer',
    role: 'designer',
    condition: 'the ticket\'s roadmap item has a user interface (has UI)',
    when: ({ item }) => item?.hasUi === true,
    reviewer: s => ({ kind: 'claude', model: s.designer.model, ...(s.designer.effort ? { effort: s.designer.effort } : {}), role: 'designer' }),
  },
];

/** The rule reviewers a ticket needs, in rule order. */
export function ruleReviewers(item: RoadmapItem | undefined, s: OrchSettings): { rule: ReviewRule; reviewer: RuleReviewer }[] {
  return REVIEW_RULES.filter(r => r.when({ item })).map(rule => ({ rule, reviewer: rule.reviewer(s) }));
}

export const ROLE_LABEL: Record<ReviewRole, string> = { designer: 'Designer' };

/** The identity of a review for merge readiness and findings: the rule role, else the selected reviewer's kind. */
export const reviewerKey = (r: { reviewer: string; role?: ReviewRole | null }) => r.role ?? r.reviewer;
