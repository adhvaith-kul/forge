// Extra reviewers by explicit rule (docs/ORCHESTRATOR.md §3.7a). The owner selects the reviewers every output needs; a
// rule adds a required reviewer with its own role, contract and context when an explicit condition on the ticket holds.
// No inference: each rule's condition reads recorded fields only. S3 adds the designer (UI items); S4 the security reviewer
// (changed paths matching the owner's security paths, or the CTO's explicit request).
import type { Item as RoadmapItem } from '../core/roadmap.ts';
import { securityReviewer, type OrchSettings, type ReviewerSetting } from './settings.ts';
import { matchesAny } from './glob.ts';
import { REVIEWER_LABEL } from './mergePolicy.ts';

export type ReviewRole = 'designer' | 'security';

export interface RuleReviewer extends ReviewerSetting { role: ReviewRole }

/** What a rule's condition may read: the roadmap item, the ticket's explicit flags, and the output's changed paths. */
export interface RuleContext {
  item: RoadmapItem | undefined;
  /** The ticket's kind ('docs' tickets are the technical writer's; they never carry a UI) and the CTO's explicit security request. */
  ticket?: { kind: 'step' | 'docs'; securityRequested: boolean };
  /** Repo-relative paths the output changes (null: not known yet). */
  changedPaths?: string[] | null;
}

export interface ReviewRule {
  id: string;
  /** How the reviewer appears in the org chart, merge card and findings. */
  label: string;
  role: ReviewRole;
  /** The condition, stated in words for the docs and the UI. */
  condition: string;
  /** The explicit condition itself. */
  when: (c: RuleContext, s: OrchSettings) => boolean;
  reviewer: (s: OrchSettings) => RuleReviewer;
}

/** The changed paths that match the owner's security paths (explicit glob rules, glob.ts). */
export function securityMatches(paths: string[] | null | undefined, s: OrchSettings): string[] {
  const globs = s.specialists.security.securityGlobs;
  return (paths ?? []).filter(p => matchesAny(p, globs) !== undefined);
}

export const REVIEW_RULES: ReviewRule[] = [
  {
    id: 'designer-ui',
    label: 'Designer',
    role: 'designer',
    condition: 'the ticket\'s roadmap item has a user interface (has UI); never on docs tickets',
    when: ({ item, ticket }) => item?.hasUi === true && ticket?.kind !== 'docs',
    reviewer: s => ({ kind: 'claude', model: s.designer.model, ...(s.designer.effort ? { effort: s.designer.effort } : {}), role: 'designer' }),
  },
  {
    id: 'security-paths',
    label: 'Security',
    role: 'security',
    condition: 'the security reviewer is on, and the output changes a path matching the security paths, or the CTO requested a security review of the ticket',
    when: ({ ticket, changedPaths }, s) => s.specialists.security.enabled && (ticket?.securityRequested === true || securityMatches(changedPaths, s).length > 0),
    reviewer: s => ({ ...securityReviewer(s), role: 'security' }),
  },
];

/** The rule reviewers a ticket's output needs, in rule order. */
export function ruleReviewers(c: RuleContext | RoadmapItem | undefined, s: OrchSettings): { rule: ReviewRule; reviewer: RuleReviewer }[] {
  // Callers that know only the roadmap item pass it alone.
  const ctx: RuleContext = c && 'item' in (c as object) && !('level' in (c as object)) ? c as RuleContext : { item: c as RoadmapItem | undefined };
  return REVIEW_RULES.filter(r => r.when(ctx, s)).map(rule => ({ rule, reviewer: rule.reviewer(s) }));
}

export const ROLE_LABEL: Record<ReviewRole, string> = { designer: REVIEWER_LABEL.designer, security: REVIEWER_LABEL.security };

/** The identity of a review for merge readiness and findings: the rule role, else the selected reviewer's kind. */
export const reviewerKey = (r: { reviewer: string; role?: ReviewRole | null }) => r.role ?? r.reviewer;
