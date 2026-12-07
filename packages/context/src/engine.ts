import {
  assert,
  LIMITS,
  prunableItems,
  type ContextCategory,
  type ContextCategoryStat,
  type ContextSnapshot,
  type HandoffPreview,
  type ProviderKind,
  type RuntimeTier,
} from '#shared';
import type { AgentSessionRow, Store } from '#store';
import { estimateTokens, modelContextWindow } from './tokens.ts';
import { ContextVault } from './vault.ts';

const ACTIVE_CATEGORIES: Array<Exclude<ContextCategory, 'free'>> = [
  'system',
  'blueprint',
  'task',
  'conversation',
  'tools',
];

/** What the active epoch of a session holds, ready to be fed into the next prompt. */
export interface EpochContext {
  sessionId: string;
  epoch: number;
  /** The Compiled Handoff Brief seeded by the last rotation into this epoch, if any. */
  compiledBrief: string | null;
  /** Ledger items of this epoch (excluding the brief itself) in order; pruned items carry their vault pointer. */
  items: Array<{ id: string; category: Exclude<ContextCategory, 'free'>; label: string; content: string; pinned: boolean; pruned: boolean }>;
  /** Prompt-ready rendering: brief first, then live items in full and pruned items as retrieval pointers. */
  text: string;
}

const HANDOFF_BRIEF_LABEL_PREFIX = 'Compiled Handoff Brief';

/** Sessions whose reported usage is remembered; the oldest report is dropped beyond it (TigerStyle: bounded). */
const MAX_REPORTED_SESSIONS = 2_000;

/** What an agent reported of its own context after a turn (`TurnUsage.contextUsed`/`contextWindow`). */
export interface ReportedContextUsage {
  contextUsed?: number;
  contextWindow?: number;
}

/** A session's last reported usage, with what it was reported for: it holds only while all of that is unchanged. */
interface ReportedEntry {
  epoch: number;
  provider: ProviderKind;
  model: string;
  externalSessionId: string | null;
  used: number;
  window: number;
  at: string;
}

export interface PruneResult {
  sessionId: string;
  prunedItemIds: string[];
  tokensSaved: number;
  snapshot: ContextSnapshot;
}

/**
 * 4-Layer Context Engine:
 *   1. ContextVault (output isolation before bloat enters the window)
 *   2. ContextLedger (exact per-category token accounting for the /context grid)
 *   3. EpochPruner (cache-aware batch pruning for Tier 1 owned loops)
 *   4. HandoffCompiler ("Compile, Don't Compact" deterministic DB-backed rotation for Tier 1 & Tier 2)
 */
export class ContextEngine {
  readonly store: Store;
  readonly vault: ContextVault;
  /**
   * The last usage each session's agent reported, in memory: after a restart a session is estimated until its agent
   * reports again. Kept apart from the ledger, which stays this client's own estimate of what it recorded.
   */
  private readonly reported = new Map<string, ReportedEntry>();

  constructor(store: Store) {
    this.store = store;
    this.vault = new ContextVault(store);
  }

  ensureSession(input: {
    projectId: string;
    agentRole: string;
    scopeType: string;
    scopeId: string;
    provider: ProviderKind;
    model: string;
    tier: RuntimeTier;
    handoffThreshold?: number;
    /** The model's context window as the runtime resolves it; by default guessed from the model's name (`modelContextWindow`). */
    modelWindow?: number;
  }): AgentSessionRow {
    const { modelWindow = modelContextWindow(input.model), ...rest } = input;
    const existing = this.store.findSession(input.projectId, input.scopeType, input.scopeId, input.agentRole);
    if (existing) {
      const changed = existing.provider !== input.provider || existing.model !== input.model || existing.tier !== input.tier;
      if (changed) this.reported.delete(existing.id); // another agent: what the old one reported says nothing of it
      if (changed || (input.modelWindow !== undefined && existing.modelWindow !== input.modelWindow)) {
        return this.store.updateSession(existing.id, {
          provider: input.provider,
          model: input.model,
          tier: input.tier,
          modelWindow,
          // Another provider, tier or model cannot resume the old agent's session: the next turn starts a new one.
          ...(changed ? { externalSessionId: null } : {}),
        })!;
      }
      return existing;
    }
    return this.store.createSession({
      ...rest,
      modelWindow,
      handoffThreshold: input.handoffThreshold ?? LIMITS.DEFAULT_HANDOFF_RATIO,
    });
  }

  recordItem(input: {
    sessionId: string;
    category: Exclude<ContextCategory, 'free'>;
    label: string;
    content: string;
    pinned?: boolean;
    vaultHandle?: string | null;
    filePath?: string | null;
  }) {
    const session = this.store.getSession(input.sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${input.sessionId} not found`);
    const tokens = estimateTokens(input.content);
    const preview = input.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    return this.store.addContextItem({
      sessionId: session.id,
      category: input.category,
      label: input.label,
      preview,
      content: input.content,
      tokens,
      pinned: input.pinned,
      vaultHandle: input.vaultHandle,
      filePath: input.filePath,
      epoch: session.epoch,
    });
  }

  /**
   * What the session's agent reported of its own context after a turn: its use and window, which the snapshot, the fill
   * meter and the auto-handoff threshold then read instead of the ledger's estimate. A turn that reported neither (or
   * no window) clears the last report, so the session is estimated again. The report holds until the session rotates,
   * changes agent or model, or loses its CLI session.
   */
  recordReportedUsage(sessionId: string, usage: ReportedContextUsage): void {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);
    const { contextUsed: used, contextWindow: window } = usage;
    this.reported.delete(sessionId);
    const valid = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    // A window that rounds to 0 tokens (e.g. 0.4) is no window: it would be stored as 0.
    if (!valid(used) || !valid(window) || Math.round(window) < 1) return;
    if (this.reported.size >= MAX_REPORTED_SESSIONS) this.reported.delete(this.reported.keys().next().value!);
    this.reported.set(sessionId, {
      epoch: session.epoch,
      provider: session.provider,
      model: session.model,
      externalSessionId: session.externalSessionId,
      used: Math.round(used),
      window: Math.round(window),
      at: new Date().toISOString(),
    });
  }

  /** The session's last report, when it still describes the session as it is now. */
  private reportedFor(session: AgentSessionRow): ReportedEntry | null {
    const r = this.reported.get(session.id);
    if (!r) return null;
    const current =
      r.epoch === session.epoch &&
      r.provider === session.provider &&
      r.model === session.model &&
      r.externalSessionId === session.externalSessionId;
    return current ? r : null;
  }

  snapshot(sessionId: string): ContextSnapshot {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);

    const items = this.store.listContextItems(session.id, session.epoch);
    const totals = new Map<Exclude<ContextCategory, 'free'>, { tokens: number; count: number }>();
    for (const c of ACTIVE_CATEGORIES) totals.set(c, { tokens: 0, count: 0 });

    let ledgerTokens = 0;
    for (const item of items) {
      const bucket = totals.get(item.category)!;
      bucket.tokens += item.tokens;
      bucket.count += 1;
      ledgerTokens += item.tokens;
    }

    // The agent's own figures when it reported them for the session as it is; else the ledger against the known window.
    const reported = this.reportedFor(session);
    const modelWindow = reported ? reported.window : session.modelWindow;
    const usedTokens = reported ? reported.used : ledgerTokens;
    const freeTokens = Math.max(0, modelWindow - usedTokens);
    const fillRatio = Math.min(1, usedTokens / Math.max(1, modelWindow));

    const categories: ContextCategoryStat[] = [
      ...ACTIVE_CATEGORIES.map((category) => {
        const b = totals.get(category)!;
        return {
          category,
          tokens: b.tokens,
          percentage: Number(((b.tokens / Math.max(1, modelWindow)) * 100).toFixed(2)),
          itemCount: b.count,
        };
      }),
      {
        category: 'free',
        tokens: freeTokens,
        percentage: Number(((freeTokens / Math.max(1, modelWindow)) * 100).toFixed(2)),
        itemCount: 0,
      },
    ];

    return {
      sessionId: session.id,
      projectId: session.projectId,
      agentRole: session.agentRole,
      provider: session.provider,
      model: session.model,
      tier: session.tier,
      modelWindow,
      usedTokens,
      freeTokens,
      fillRatio: Number(fillRatio.toFixed(4)),
      usageSource: reported ? 'reported' : 'estimated',
      ledgerTokens,
      ...(reported ? { reportedAt: reported.at } : {}),
      handoffThreshold: session.handoffThreshold,
      epoch: session.epoch,
      handoffCount: session.handoffCount,
      canSurgicalPrune: session.tier === 'owned',
      categories,
      items: items.map(({ content: _content, ...meta }) => meta),
      updatedAt: session.updatedAt,
    };
  }

  /**
   * The active epoch's working context for the NEXT prompt: the compiled handoff brief (if the
   * session rotated) plus every ledger item, with pruned items reduced to their vault pointers.
   * Callers exclude categories they already send another way (e.g. 'system' prompts).
   */
  buildEpochContext(sessionId: string, opts: { excludeCategories?: Array<Exclude<ContextCategory, 'free'>> } = {}): EpochContext {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);
    const exclude = new Set(opts.excludeCategories ?? []);
    const all = this.store.listContextItems(sessionId, session.epoch);
    const briefItem = all.find((i) => i.category === 'blueprint' && i.label.startsWith(HANDOFF_BRIEF_LABEL_PREFIX));
    const items = all
      .filter((i) => i.id !== briefItem?.id && !exclude.has(i.category))
      .map((i) => ({ id: i.id, category: i.category, label: i.label, content: i.content, pinned: i.pinned, pruned: i.pruned }));

    const sections: string[] = [];
    if (briefItem) sections.push(briefItem.content);
    const live = items.filter((i) => !i.pruned);
    const pruned = items.filter((i) => i.pruned);
    if (live.length > 0) {
      sections.push(`## Working Context (epoch ${session.epoch})\n${live.map((i) => `### ${i.label}${i.pinned ? ' (pinned)' : ''}\n${i.content}`).join('\n\n')}`);
    }
    if (pruned.length > 0) {
      sections.push(`## Pruned Context (retrieve with context_query)\n${pruned.map((i) => `- ${i.content}`).join('\n')}`);
    }
    return {
      sessionId,
      epoch: session.epoch,
      compiledBrief: briefItem?.content ?? null,
      items,
      text: sections.join('\n\n'),
    };
  }

  shouldAutoRotate(sessionId: string): boolean {
    const snap = this.snapshot(sessionId);
    return snap.fillRatio >= snap.handoffThreshold;
  }

  pinItem(sessionId: string, itemId: string, pinned: boolean): ContextSnapshot {
    const items = this.store.listContextItems(sessionId);
    assert(items.some((i) => i.id === itemId), 'CONTEXT_ITEM_NOT_FOUND', `Item ${itemId} not in session ${sessionId}`);
    this.store.setContextItemPin(itemId, pinned);
    return this.snapshot(sessionId);
  }

  /** Manual surgical prune of one context item (Tier 1 owned loops only). */
  pruneItem(sessionId: string, itemId: string): PruneResult {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);
    assert(
      session.tier === 'owned',
      'TIER_NO_SURGICAL_PRUNE',
      'Managed CLI sessions cannot surgically edit mid-history items. Use Preview & Rotate Handoff instead.',
    );

    const items = this.store.listContextItems(sessionId, session.epoch);
    const target = items.find((i) => i.id === itemId);
    assert(target, 'CONTEXT_ITEM_NOT_FOUND', `Item ${itemId} not in current epoch`);
    assert(!target.pinned, 'ITEM_PINNED', 'Unpin this item before pruning it.');
    if (target.pruned) {
      return { sessionId, prunedItemIds: [], tokensSaved: 0, snapshot: this.snapshot(sessionId) };
    }

    const handle = target.vaultHandle ?? this.vault.captureIfLarge({
      projectId: session.projectId,
      sessionId,
      sourceTool: 'manual_prune',
      label: target.label,
      rawContent: target.content,
      inlineLimit: 0,
    }).handle;

    const replacement = `[Pruned: ${target.label}${handle ? ` · retrieve via context_query(handle="${handle}")` : ''}]`;
    const newTokens = estimateTokens(replacement);
    const saved = Math.max(0, target.tokens - newTokens);
    this.store.pruneContextItem(target.id, replacement, newTokens);

    this.store.recordObs({
      projectId: session.projectId,
      sessionId,
      kind: 'prune',
      provider: session.provider,
      model: session.model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      durationMs: 0,
      meta: { mode: 'manual', prunedCount: 1, tokensSaved: saved },
    });

    return { sessionId, prunedItemIds: [target.id], tokensSaved: saved, snapshot: this.snapshot(sessionId) };
  }

  /**
   * Cache-aware epoch pruning (Tier 1 only):
   *  - Deduplicates superseded file reads (same filePath read earlier → fold older copy)
   *  - Folds stale unpinned tool outputs older than the most recent 4 tool calls into Vault pointers
   *  - Never touches pinned items, system prompts, or Blueprint docs
   */
  runEpochPrune(sessionId: string): PruneResult {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);
    assert(
      session.tier === 'owned',
      'TIER_NO_SURGICAL_PRUNE',
      'Automatic mid-history pruning applies to Tier 1 owned loops; Tier 2 CLI sessions use Compiled Handoffs.',
    );

    const items = this.store.listContextItems(sessionId, session.epoch);
    const prunedIds: string[] = [];
    let tokensSaved = 0;

    for (const { item, reason } of prunableItems(items)) {
      const handle = item.vaultHandle ?? this.vault.captureIfLarge({
        projectId: session.projectId,
        sessionId,
        sourceTool: 'epoch_prune',
        label: item.label,
        rawContent: item.content,
        inlineLimit: 0,
      }).handle;

      const replacement = `[Pruned (${reason}): ${item.label}${handle ? ` · context_query(handle="${handle}")` : ''}]`;
      const newTokens = estimateTokens(replacement);
      tokensSaved += Math.max(0, item.tokens - newTokens);
      this.store.pruneContextItem(item.id, replacement, newTokens);
      prunedIds.push(item.id);
    }

    if (prunedIds.length > 0) {
      this.store.recordObs({
        projectId: session.projectId,
        sessionId,
        kind: 'prune',
        provider: session.provider,
        model: session.model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        durationMs: 0,
        meta: { mode: 'epoch', prunedCount: prunedIds.length, tokensSaved },
      });
    }

    return { sessionId, prunedItemIds: prunedIds, tokensSaved, snapshot: this.snapshot(sessionId) };
  }

  /**
   * "Compile, Don't Compact": Deterministically compiles a clean Working State Brief from SQLite
   * so session handoffs never rely on lossy LLM prose auto-compaction.
   */
  previewHandoff(sessionId: string): HandoffPreview {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);

    const project = this.store.getProject(session.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${session.projectId} not found`);

    const currentItems = this.store.listContextItems(sessionId, session.epoch);
    const currentTokens = currentItems.reduce((sum, i) => sum + i.tokens, 0);
    const pinnedItems = currentItems.filter((i) => i.pinned);
    const vaultHandles = [...new Set(currentItems.map((i) => i.vaultHandle).filter((h): h is string => Boolean(h)))];

    // Approved snapshots only: a handoff must never carry unapproved draft edits forward.
    const docs = this.store.listApprovedBlueprintDocs(project.id);
    const memoryDoc = docs.find((d) => d.kind === 'memory' && d.slug === 'memory');
    const mapDoc = docs.find((d) => d.kind === 'map' && d.slug === 'map');
    const approvedDocs = docs.filter((d) => d.kind !== 'memory' && d.kind !== 'map');
    const tasks = this.store.listTasks(project.id);
    const openInbox = this.store.listInbox(project.id, false);

    const sections: string[] = [
      `# Compiled Handoff Brief (Epoch ${session.epoch} → ${session.epoch + 1})`,
      `Project: **${project.name}** · Role: **${session.agentRole}** · Repo: \`${project.repoPath}\``,
    ];

    if (memoryDoc?.content.trim()) {
      sections.push(`## Project Memory & Conventions (.assembly-line/memory.md)\n${memoryDoc.content.trim()}`);
    }

    if (mapDoc?.content.trim()) {
      sections.push(`## Codebase Architecture Map (.assembly-line/map.md)\n${mapDoc.content.trim().slice(0, 3000)}`);
    }

    if (approvedDocs.length > 0) {
      sections.push(
        `## Approved Blueprint Documents\n` +
          approvedDocs
            .map((d) => `- [${d.kind}] **${d.title}** (approved v${d.approvedVersion}${d.repoFilePath ? ` · \`${d.repoFilePath}\`` : ''})`)
            .join('\n'),
      );
    }

    if (tasks.length > 0) {
      const active = tasks.filter((t) => t.status !== 'merged');
      sections.push(
        `## Active Plan & Build State (${active.length} open / ${tasks.length} total)\n` +
          active
            .slice(0, 20)
            .map(
              (t) =>
                `- \`${t.id}\` [${t.status} · ${t.track}] **${t.title}**` +
                (t.prNumber ? ` (PR #${t.prNumber}, CI: ${t.ciStatus})` : '') +
                (t.changedFiles.length ? ` · files: ${t.changedFiles.slice(0, 4).join(', ')}` : '') +
                (t.blockedReason ? ` · BLOCKED: ${t.blockedReason}` : ''),
            )
            .join('\n'),
      );
    }

    if (openInbox.length > 0) {
      sections.push(
        `## Open Founder Inbox Items (${openInbox.length})\n` +
          openInbox.map((i) => `- [${i.kind}] **${i.title}** (${i.entityType}:${i.entityId})`).join('\n'),
      );
    }

    if (pinnedItems.length > 0) {
      sections.push(
        `## Pinned Working Context (${pinnedItems.length})\n` +
          pinnedItems.map((p) => `### ${p.label}\n${p.content}`).join('\n\n'),
      );
    }

    if (vaultHandles.length > 0) {
      sections.push(
        `## Retrievable Vault Handles from Epoch ${session.epoch}\n` +
          vaultHandles
            .slice(-12)
            .map((h) => {
              const entry = this.store.getVaultEntry(h, { projectId: project.id, sideChatId: this.store.sideChatOf(session.id) });
              return `- \`${h}\`: ${entry?.summary ?? 'stored tool output'}`;
            })
            .join('\n'),
      );
    }

    const compiledBrief = sections.join('\n\n');
    const estimatedTokens = estimateTokens(compiledBrief);

    return {
      sessionId,
      fromEpoch: session.epoch,
      toEpoch: session.epoch + 1,
      compiledBrief,
      estimatedTokens,
      tokensSaved: Math.max(0, currentTokens - estimatedTokens),
      pinnedItemCount: pinnedItems.length,
      vaultHandleCount: vaultHandles.length,
    };
  }

  rotateHandoff(sessionId: string): { preview: HandoffPreview; snapshot: ContextSnapshot } {
    const session = this.store.getSession(sessionId);
    assert(session, 'SESSION_NOT_FOUND', `Agent session ${sessionId} not found`);

    const preview = this.previewHandoff(sessionId);
    const currentItems = this.store.listContextItems(sessionId, session.epoch);
    const pinnedItems = currentItems.filter((i) => i.pinned);
    const systemItems = currentItems.filter((i) => i.category === 'system');

    const nextEpoch = session.epoch + 1;
    this.reported.delete(sessionId); // the next epoch starts a new CLI session, which has reported nothing yet
    this.store.updateSession(sessionId, {
      epoch: nextEpoch,
      handoffCount: session.handoffCount + 1,
      externalSessionId: null, // Forces ACP CLI to start a clean fresh session with the compiled brief
    });

    // Carry over system prompt items into the new epoch
    for (const sys of systemItems) {
      this.store.addContextItem({
        sessionId,
        category: 'system',
        label: sys.label,
        preview: sys.preview,
        content: sys.content,
        tokens: sys.tokens,
        pinned: sys.pinned,
        epoch: nextEpoch,
      });
    }

    // Seed the compiled brief
    this.store.addContextItem({
      sessionId,
      category: 'blueprint',
      label: `${HANDOFF_BRIEF_LABEL_PREFIX} (Epoch ${nextEpoch})`,
      preview: preview.compiledBrief.replace(/\s+/g, ' ').slice(0, 180),
      content: preview.compiledBrief,
      tokens: preview.estimatedTokens,
      pinned: false,
      epoch: nextEpoch,
    });

    // Preserve explicit pins as pinned items in the new epoch
    for (const pin of pinnedItems) {
      if (pin.category === 'system') continue;
      this.store.addContextItem({
        sessionId,
        category: pin.category,
        label: pin.label,
        preview: pin.preview,
        content: pin.content,
        tokens: pin.tokens,
        pinned: true,
        vaultHandle: pin.vaultHandle,
        filePath: pin.filePath,
        epoch: nextEpoch,
      });
    }

    this.store.recordObs({
      projectId: session.projectId,
      sessionId,
      kind: 'handoff',
      provider: session.provider,
      model: session.model,
      inputTokens: preview.estimatedTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      durationMs: 0,
      meta: {
        fromEpoch: preview.fromEpoch,
        toEpoch: preview.toEpoch,
        tokensSaved: preview.tokensSaved,
        pinnedItemCount: preview.pinnedItemCount,
      },
    });

    return { preview, snapshot: this.snapshot(sessionId) };
  }
}
