import {
  ArchitectureDraftSchema,
  CouplingStatusSchema,
  InboxOptionSchema,
  PIPELINE_LIMITS,
  SecondOpinionSchema,
  assert,
  type ArchitectureDraft,
  type Initiative,
  type Project,
  type RailUpdateMeta,
  type SecondOpinion,
  type SimplicityCut,
  type StudioMessage,
  type Turn,
} from '#shared';
import { estimateTokens } from '#context';
import type { Store } from '#store';
import { z } from 'zod';
import { asRecord, bullets, chatReplyOf, extractJsonObject, formatTokens, normalizeId, plural } from './parse.ts';
import type { PipelineHost } from './pipeline-host.ts';
import { SECOND_OPINION_PROMPT } from './prompts.ts';
import { buildTurnReceipt, composeSpecMarkdown } from './render.ts';

/** Hard cap on what one Second Opinion may raise into the Inbox (TigerStyle: nothing unbounded). */
const MAX_SECOND_OPINION_DECISIONS = 3;

const SecondOpinionOutputSchema = z.object({
  summary: z.string().trim().min(1).max(PIPELINE_LIMITS.maxText),
  couplingStatus: CouplingStatusSchema,
  couplingRisks: z.array(z.string()).max(PIPELINE_LIMITS.maxItems).default([]),
  hiddenAssumptions: z.array(z.string()).max(PIPELINE_LIMITS.maxItems).default([]),
  simplicityCuts: z
    .array(z.object({ id: z.unknown().optional(), text: z.string().trim().min(1), rationale: z.string().default('') }))
    .max(PIPELINE_LIMITS.maxItems)
    .default([]),
  decisions: z
    .array(
      z.object({
        id: z.unknown().optional(),
        question: z.string().trim().min(1).max(PIPELINE_LIMITS.maxText),
        options: z.array(InboxOptionSchema).max(PIPELINE_LIMITS.maxOptions).default([]),
      }),
    )
    .max(PIPELINE_LIMITS.maxItems)
    .default([]),
});

/** The Inbox decisions earlier Second Opinions of this initiative raised. */
export function secondOpinionDecisionIds(store: Store, initiativeId: string): string[] {
  return store
    .listStudioMessages(initiativeId)
    .filter((m) => m.role === 'second_opinion')
    .flatMap((m) => (Array.isArray(m.meta.decisionIds) ? (m.meta.decisionIds as unknown[]).filter((d): d is string => typeof d === 'string') : []));
}

/** One cross-family adversarial audit of the current Architecture draft; its answer is applied in one unit. */
export async function runSecondOpinionTurn(
  host: PipelineHost,
  initiative: Initiative,
  project: Project,
  draft: ArchitectureDraft,
  turn: Turn,
): Promise<{ initiative: Initiative; secondOpinion: SecondOpinion; message: StudioMessage }> {
  const lead = host.resolveRole(project.id, 'architect');
  const auditor = host.pickCrossFamilyChallenger(project.id, lead.provider, lead.model);

  const userContent = [
    `# Initiative: ${initiative.title}`,
    initiative.scopeBrief ? `## Scope summary\n${initiative.scopeBrief.summary}` : `Intent: ${initiative.intent}`,
    `## Architecture draft (${draft.couplingStatus}: ${draft.couplingSummary})\n${composeSpecMarkdown(draft)}`,
    `## Proposed Tasks\n${draft.proposedTasks.map((t) => `- ${t.id}: ${t.title}${t.dependsOn.length ? ` (after ${t.dependsOn.join(', ')})` : ''}${t.enabled ? '' : ' [disabled]'}`).join('\n')}`,
    draft.simplicityCuts.length ? `## Cuts already listed\n${bullets(draft.simplicityCuts.map((c) => c.text))}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const { result, sessionId, account } = await host.runStructuredTurn({
    project,
    initiative,
    agentRole: 'studio:second-opinion',
    turn,
    provider: auditor.provider,
    model: auditor.model,
    systemPrompt: SECOND_OPINION_PROMPT,
    userContent,
    inputLabel: 'Architecture draft under audit',
    obsKind: 'review',
    obsMeta: { phase: 'architecture', call: 'second_opinion' },
  });

  // Never let a same-family or simulated audit pass itself off as cross-family.
  const leadFamily = host.runtime.familyOf(lead.provider, lead.model);
  const crossFamily = result.family !== leadFamily && result.family !== 'fake';
  const warnings = crossFamily
    ? []
    : [
        result.family === 'fake'
          ? 'Ran on the offline simulator, not a real model: NOT a cross-family check.'
          : `Ran on the Architect's own model family (${result.family}): NOT a cross-family check. Assign a role from another family.`,
      ];
  const rawOpinion = asRecord(extractJsonObject(result.text));
  const out = SecondOpinionOutputSchema.parse(rawOpinion);
  const secondOpinion = SecondOpinionSchema.parse({
    provider: result.provider,
    model: result.model,
    family: result.family,
    crossFamily,
    summary: out.summary,
    couplingStatus: out.couplingStatus,
    couplingRisks: out.couplingRisks,
    hiddenAssumptions: out.hiddenAssumptions,
    warnings,
    createdAt: new Date().toISOString(),
  });

  // Re-running replaces earlier un-applied Second Opinion cuts; anything the user applied stays.
  const keptCuts = draft.simplicityCuts.filter((c) => c.source === 'architect' || c.applied);
  const taken = new Set(keptCuts.map((c) => c.id));
  const known = new Set(keptCuts.map((c) => c.text.trim().toLowerCase()));
  const newCuts: SimplicityCut[] = out.simplicityCuts
    .filter((c) => !known.has(c.text.trim().toLowerCase()))
    .map((c, i) => ({ id: normalizeId(c.id, 'so-cut', i, taken), text: c.text, rationale: c.rationale, applied: false, source: 'second_opinion' }));
  const nextDraft = ArchitectureDraftSchema.parse({ ...draft, simplicityCuts: [...keptCuts, ...newCuts], secondOpinion });

  return host.applyAnswer(initiative, () => {
    account();
    const dismissed = host.dismissSuperseded(secondOpinionDecisionIds(host.store, initiative.id));
    const decisionIds: string[] = [];
    if (secondOpinion.couplingStatus === 'coupled') {
      decisionIds.push(
        host.raiseDecision({
          projectId: project.id,
          initiativeId: initiative.id,
          title: `Second Opinion: coupling in "${initiative.title}"`,
          body: `${secondOpinion.summary}\n\nCoupling risks:\n${bullets(secondOpinion.couplingRisks)}`,
          options: [
            { id: 'redraft', label: 'Redraft the Architecture to decouple', consequence: 'One more Architecture call before Build', recommended: true },
            { id: 'proceed', label: 'Accept the coupling and proceed', consequence: 'Recorded as an explicit exception' },
          ],
          requestedBy: 'agent:second_opinion',
        }),
      );
    }
    for (const d of out.decisions) {
      if (d.options.length < 2 || decisionIds.length >= MAX_SECOND_OPINION_DECISIONS) continue;
      decisionIds.push(
        host.raiseDecision({
          projectId: project.id,
          initiativeId: initiative.id,
          title: d.question,
          body: `Raised by the Second Opinion on "${initiative.title}".`,
          options: d.options,
          requestedBy: 'agent:second_opinion',
        }),
      );
    }
    if (decisionIds.length + dismissed > 0) host.inboxChanged(project.id);

    host.store.updateInitiative(initiative.id, {
      architectureDraft: nextDraft,
      ...(initiative.status === 'framing' ? { status: 'challenged' as const } : {}),
    });
    const railUpdate: RailUpdateMeta = {
      tab: 'spec',
      label: 'Second Opinion',
      detail: [
        plural(secondOpinion.couplingRisks.length, 'risk'),
        `${plural(newCuts.length, 'suggested cut')}`,
        decisionIds.length ? plural(decisionIds.length, 'decision') : '',
      ]
        .filter(Boolean)
        .join(' · '),
    };
    const message = host.appendReply(initiative, {
      authorId: 'agent:second_opinion',
      authorName: 'Second Opinion',
      role: 'second_opinion',
      provider: result.provider,
      model: result.model,
      // The audit's honesty warnings (same-family / simulated) stay visible in chat; everything else is in the rail.
      text: [chatReplyOf(rawOpinion, secondOpinion.summary), ...warnings.map((w) => `> ${w}`)].join('\n\n'),
      meta: {
        phase: initiative.phase,
        turnId: turn.turnId,
        secondOpinion,
        decisionIds,
        railUpdate,
        receipt: buildTurnReceipt(result, sessionId, `Audited the Architecture draft only (~${formatTokens(estimateTokens(userContent))} tokens)`),
      },
    });
    return { secondOpinion, message };
  });
}
