import type { ArchitectureDraft, Initiative, InboxOption, Project, ProviderKind, StudioMessage, Turn } from '#shared';
import type { RuntimeRegistry, RuntimeTurnResult } from '#runtime';
import type { Store } from '#store';

/** Most recent chat messages a specialist (or the Scope call) sees. */
export const MAX_HISTORY_MESSAGES = 16;

/** What one structured call needs. */
export interface StructuredTurnInput {
  project: Project;
  initiative: Initiative;
  agentRole: string;
  turn: Turn;
  provider: ProviderKind;
  model: string;
  systemPrompt: string;
  userContent: string;
  inputLabel: string;
  obsKind: 'turn' | 'review';
  obsMeta: Record<string, unknown>;
}

/**
 * The part of the Studio service the pipeline steps (scope, architecture, second opinion) run on. The service
 * builds one over its own state; the steps never reach into the service itself, so each is its own module.
 */
export interface PipelineHost {
  readonly store: Store;
  readonly runtime: RuntimeRegistry;
  resolveRole(projectId: string, role: 'pm' | 'architect' | 'designer'): { provider: ProviderKind; model: string };
  pickCrossFamilyChallenger(projectId: string, leadProvider: ProviderKind, leadModel?: string): { provider: ProviderKind; model: string };
  discoveryMessages(initiativeId: string): StudioMessage[];
  projectGroundTruth(projectId: string): string;
  runStructuredTurn(input: StructuredTurnInput): Promise<{ result: RuntimeTurnResult; sessionId: string; account: () => void }>;
  applyAnswer<T extends object>(initiative: Initiative, apply: () => T): T & { initiative: Initiative };
  appendReply(initiative: Initiative, reply: Omit<Parameters<Store['appendStudioMessage']>[0], 'projectId' | 'initiativeId' | 'authorKind'>): StudioMessage;
  raiseDecision(input: {
    projectId: string;
    initiativeId: string;
    title: string;
    body: string;
    options: InboxOption[];
    requestedBy: string;
  }): string;
  inboxChanged(projectId: string): void;
  dismissSuperseded(decisionIds: ReadonlyArray<string | null>): number;
  syncLivingSpec(project: Project, initiative: Initiative, draft: ArchitectureDraft): unknown;
}
