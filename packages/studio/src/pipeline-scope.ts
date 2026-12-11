import { OpenQuestionSchema, ScopeBriefSchema, type Initiative, type Project, type RailUpdateMeta, type ScopeBrief, type StudioMessage, type Turn } from '#shared';
import { attachmentReference } from '#shared/attachment-text';
import { asArray, asRecord, chatReplyOf, extractJsonObject, normalizeId, plural } from './parse.ts';
import { MAX_HISTORY_MESSAGES, type PipelineHost } from './pipeline-host.ts';
import { SCOPE_BRIEF_PROMPT } from './prompts.ts';
import { buildTurnReceipt, renderScopeBrief } from './render.ts';

/** The Scope Brief always covers these six bases (directions, flaws, OSS, priorities, assumptions, open questions). */
const SCOPE_BASES_COUNT = 6;
/** Hard cap on what one Scope Brief may raise into the Inbox (TigerStyle: nothing unbounded). */
const MAX_SCOPE_DECISIONS = 4;

/** Phase 1: one structured call producing a Scope Brief; its answer is applied in one unit. */
export async function runScopeTurn(
  host: PipelineHost,
  initiative: Initiative,
  project: Project,
  turn: Turn,
): Promise<{ initiative: Initiative; brief: ScopeBrief; message: StudioMessage }> {
  const { provider, model } = host.resolveRole(project.id, 'pm');

  const transcript = host.discoveryMessages(initiative.id)
    .slice(-MAX_HISTORY_MESSAGES)
    .map((m) => [`[${m.authorName}]: ${m.text}`, ...(m.attachments ?? []).map(attachmentReference)].join('\n'))
    .join('\n\n');
  const userContent = [
    `# Initiative: ${initiative.title}`,
    `Intent: ${initiative.intent}`,
    initiative.verificationOracle ? `Verification so far: ${initiative.verificationOracle}` : '',
    initiative.scopeBrief ? `## Previous Scope Brief (refine it)\n${renderScopeBrief(initiative.scopeBrief)}` : '',
    transcript ? `## Discovery transcript\n${transcript}` : '',
    host.projectGroundTruth(project.id),
  ]
    .filter(Boolean)
    .join('\n\n');

  const { result, sessionId, account } = await host.runStructuredTurn({
    project,
    initiative,
    agentRole: 'studio:scope',
    turn,
    provider,
    model,
    systemPrompt: SCOPE_BRIEF_PROMPT,
    userContent,
    inputLabel: 'Scope input: intent + discovery',
    obsKind: 'turn',
    obsMeta: { phase: 'scope', call: 'draft_scope' },
  });

  const raw = asRecord(extractJsonObject(result.text));
  const questionIds = new Set<string>();
  const parsed = ScopeBriefSchema.parse({
    ...raw,
    openQuestions: asArray(raw.openQuestions).map((q, i) => {
      const rec = asRecord(q);
      return OpenQuestionSchema.parse({ ...rec, id: normalizeId(rec.id, 'q', i, questionIds), decisionId: null });
    }),
    createdAt: new Date().toISOString(),
    model: result.model,
  });

  return host.applyAnswer(initiative, () => {
    account();
    // Questions that are real choices become clickable Inbox decisions (bounded); a redraft supersedes old ones.
    const dismissed = host.dismissSuperseded(initiative.scopeBrief?.openQuestions.map((q) => q.decisionId) ?? []);
    let raised = 0;
    const brief: ScopeBrief = {
      ...parsed,
      openQuestions: parsed.openQuestions.map((q) => {
        if (q.options.length < 2 || raised >= MAX_SCOPE_DECISIONS) return q;
        raised++;
        const decisionId = host.raiseDecision({
          projectId: project.id,
          initiativeId: initiative.id,
          title: q.question,
          body: q.why || `Raised by the Scope Brief for "${initiative.title}".`,
          options: q.options,
          requestedBy: 'agent:pm',
        });
        return { ...q, decisionId };
      }),
    };
    if (raised + dismissed > 0) host.inboxChanged(project.id);

    host.store.updateInitiative(initiative.id, { scopeBrief: brief, phase: 'scope' });
    const railUpdate: RailUpdateMeta = {
      tab: 'scope',
      label: 'Updated Scope',
      detail: [`${SCOPE_BASES_COUNT} bases checked`, raised > 0 ? plural(raised, 'decision') : ''].filter(Boolean).join(' · '),
    };
    const message = host.appendReply(initiative, {
      authorId: 'agent:pm',
      authorName: 'Product Lead',
      role: 'scope',
      provider: result.provider,
      model: result.model,
      text: chatReplyOf(raw, brief.summary),
      meta: { phase: 'scope', turnId: turn.turnId, scopeBrief: brief, railUpdate, receipt: buildTurnReceipt(result, sessionId) },
    });
    return { brief, message };
  });
}
