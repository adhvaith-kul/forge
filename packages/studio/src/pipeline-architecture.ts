import {
  ArchitectureDraftSchema,
  TaskTrackSchema,
  type ArchitectureDraft,
  type Initiative,
  type Project,
  type RailUpdateMeta,
  type StudioMessage,
  type Turn,
} from '#shared';
import { estimateTokens } from '#context';
import { asArray, asRecord, chatReplyOf, extractJsonObject, formatTokens, normalizeId, plural } from './parse.ts';
import type { PipelineHost } from './pipeline-host.ts';
import { secondOpinionDecisionIds } from './pipeline-second-opinion.ts';
import { ARCHITECTURE_DRAFT_PROMPT } from './prompts.ts';
import { assertProposedTaskOrder, buildTurnReceipt, renderScopeBrief } from './render.ts';

/** Phase 2: one structured call drafting the Architecture from the locked Scope Brief only; its answer is applied in one unit. */
export async function runArchitectureTurn(
  host: PipelineHost,
  initiative: Initiative,
  project: Project,
  turn: Turn,
): Promise<{ initiative: Initiative; draft: ArchitectureDraft; message: StudioMessage }> {
  const { provider, model } = host.resolveRole(project.id, 'architect');

  // Slim carry-forward: the brief replaces the discovery transcript.
  const discovery = host.discoveryMessages(initiative.id);
  const droppedTokens = discovery.reduce((sum, m) => sum + estimateTokens(m.text), 0);
  const briefText = initiative.scopeBrief ? renderScopeBrief(initiative.scopeBrief) : '';
  const decided = (initiative.scopeBrief?.openQuestions ?? []).flatMap((q) => {
    const item = q.decisionId ? host.store.getInboxItem(q.decisionId) : undefined;
    const choice = item?.chosenOption ? q.options.find((o) => o.id === item.chosenOption) : undefined;
    return choice ? [`- ${q.question} → ${choice.label}`] : [];
  });
  const previous = initiative.architectureDraft;
  const keepFromPrevious = previous
    ? [
        ...previous.simplicityCuts.filter((c) => !c.applied && c.source === 'architect').map((c) => `- Keep in scope (user restored): ${c.text}`),
        ...previous.proposedTasks.filter((t) => !t.enabled).map((t) => `- Drop (user disabled): ${t.title}`),
      ]
    : [];
  const userContent = [
    `# Initiative: ${initiative.title}`,
    `Intent: ${initiative.intent}`,
    briefText
      ? `## Locked Scope Brief\n${briefText}`
      : initiative.deepen
        ? `## Brief\n${initiative.deepen.rewrittenBrief}`
        : '',
    decided.length ? `## Decided\n${decided.join('\n')}` : '',
    initiative.verificationOracle ? `## Verification so far\n${initiative.verificationOracle}` : '',
    keepFromPrevious.length ? `## User edits to honor from the previous draft\n${keepFromPrevious.join('\n')}` : '',
    `UI in scope: ${initiative.hasUi ? 'yes' : 'no'}`,
    host.projectGroundTruth(project.id),
  ]
    .filter(Boolean)
    .join('\n\n');
  const note = initiative.scopeBrief
    ? `Carried forward locked Scope Brief (~${formatTokens(estimateTokens(briefText))} tokens) · dropped ${discovery.length} discovery messages (~${formatTokens(droppedTokens)} tokens)`
    : `No Scope Brief · carried title + intent only · dropped ${discovery.length} discovery messages (~${formatTokens(droppedTokens)} tokens)`;

  const { result, sessionId, account } = await host.runStructuredTurn({
    project,
    initiative,
    agentRole: 'studio:architecture',
    turn,
    provider,
    model,
    systemPrompt: ARCHITECTURE_DRAFT_PROMPT,
    userContent,
    inputLabel: initiative.scopeBrief ? 'Carried forward: locked Scope Brief' : 'Carried forward: intent',
    obsKind: 'turn',
    obsMeta: { phase: 'architecture', call: 'draft_architecture' },
  });

  const raw = asRecord(extractJsonObject(result.text));
  const taskIds = new Set<string>();
  const rawTasks = asArray(raw.proposedTasks).map((t) => asRecord(t));
  // Map the model's ids to normalized ids first so dependsOn can be rewritten consistently.
  const idMap = new Map<string, string>();
  const normalizedTaskIds = rawTasks.map((t, i) => {
    const id = normalizeId(t.id, 't', i, taskIds);
    if (typeof t.id === 'string') idMap.set(t.id, id);
    return id;
  });
  const cutIds = new Set<string>();
  const draft = ArchitectureDraftSchema.parse({
    ...raw,
    proposedTasks: rawTasks.map((t, i) => ({
      ...t,
      id: normalizedTaskIds[i],
      track: TaskTrackSchema.safeParse(t.track).success ? t.track : 'feature',
      verification: typeof t.verification === 'string' ? t.verification : '',
      dependsOn: asArray(t.dependsOn).map((d) => idMap.get(String(d)) ?? String(d)),
      enabled: true,
    })),
    simplicityCuts: asArray(raw.simplicityCuts).map((c, i) => {
      const rec = asRecord(c);
      return { ...rec, id: normalizeId(rec.id, 'cut', i, cutIds), rationale: typeof rec.rationale === 'string' ? rec.rationale : '', applied: true, source: 'architect' };
    }),
    secondOpinion: null,
    createdAt: new Date().toISOString(),
    model: result.model,
  });
  assertProposedTaskOrder(draft.proposedTasks);

  return host.applyAnswer(initiative, () => {
    account();
    // A redraft supersedes the previous Second Opinion and its decisions.
    if (previous?.secondOpinion && host.dismissSuperseded(secondOpinionDecisionIds(host.store, initiative.id)) > 0) host.inboxChanged(project.id);

    const updated = host.store.updateInitiative(initiative.id, {
      architectureDraft: draft,
      verificationOracle: draft.verification,
      phase: 'architecture',
    })!;
    host.syncLivingSpec(project, updated, draft);

    const railUpdate: RailUpdateMeta = {
      tab: 'spec',
      label: 'Drafted Architecture',
      detail: [
        plural(draft.proposedTasks.length, 'task'),
        `${plural(draft.simplicityCuts.length, 'cut')} applied`,
        draft.couplingStatus === 'decoupled' ? 'Decoupled' : 'Coupled',
      ].join(' · '),
    };
    const message = host.appendReply(initiative, {
      authorId: 'agent:architect',
      authorName: 'Architect',
      role: 'architecture',
      provider: result.provider,
      model: result.model,
      text: chatReplyOf(raw, draft.couplingSummary),
      meta: { phase: 'architecture', turnId: turn.turnId, architectureDraft: draft, railUpdate, receipt: buildTurnReceipt(result, sessionId, note) },
    });
    return { draft, message };
  });
}
