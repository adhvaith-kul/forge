import crypto from 'node:crypto';
import { isApproved, type BlueprintDoc, type Initiative } from '#shared';

/**
 * Names a plan: equal exactly when an approval would act on the same things, which are the Architecture draft, the
 * Scope Brief, Verification, and the versions of the initiative's documents.
 */
export function planRevision(initiative: Omit<Initiative, 'planRevision'>, docs: ReadonlyArray<Pick<BlueprintDoc, 'id' | 'version'>>): string {
  const { architectureDraft, scopeBrief, verificationOracle, title, intent, deepen } = initiative;
  // Without a draft an approval makes one task of these. Once approved, there is none to come.
  const onlyTask = architectureDraft === null && !isApproved(initiative) ? [title, intent, deepen?.rewrittenBrief ?? null] : null;
  const actsOn = [architectureDraft, scopeBrief, verificationOracle, docs.map((d) => [d.id, d.version]), onlyTask];
  return crypto.createHash('sha256').update(JSON.stringify(actsOn)).digest('hex');
}
