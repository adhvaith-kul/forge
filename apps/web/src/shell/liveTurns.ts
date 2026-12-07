import type { ServerEvent, Turn } from '#shared';
import { createEmitter } from './emitter.ts';

/** What has happened in one turn since it started here. */
export interface TurnActivity {
  /** Reply text so far; null when its beginning was missed (joined or reconnected mid-turn). */
  readonly text: string | null;
  /** Names of the tool calls running now, oldest first. */
  readonly tools: readonly string[];
  /**
   * The model's reasoning so far, where its provider sends it; absent until some arrives. Like `text`, only kept for a
   * turn seen from its start.
   */
  readonly thought?: string;
  /** Its message is stored: the thread shows that instead. */
  readonly replied: boolean;
}

export interface LiveState {
  /** Turns in flight, in the order they were learned. The same array until a turn starts or ends. */
  readonly turns: readonly LiveTurn[];
  readonly activity: ReadonlyMap<string, TurnActivity>;
  /** Counts events, so a loaded list can be told from what happened while it was loading. */
  readonly seq: number;
  /** Recently ended turns; a list loaded before the end must not bring one back. */
  readonly ended: readonly string[];
}

export interface LiveTurn extends Turn {
  readonly projectId: string;
  /** `seq` when it was learned. */
  readonly since: number;
}

export type LiveAction =
  | { type: 'event'; event: ServerEvent }
  /** A project's turns as the server listed them, for a request made when the state was at `since`. */
  | { type: 'loaded'; projectId: string; turns: readonly Turn[]; since: number }
  /** The event stream broke: whatever came meanwhile is missing. */
  | { type: 'gap' };

const MAX_TURNS = 200;
const MAX_ENDED = 200;
const MAX_TEXT = 200_000;
const MAX_THOUGHT = 50_000;
const MAX_TOOLS = 20;

export const NO_LIVE: LiveState = { turns: [], activity: new Map(), seq: 0, ended: [] };

const STARTED: TurnActivity = { text: '', tools: [], replied: false };
const JOINED: TurnActivity = { text: null, tools: [], replied: false };

/** Events that change the records a project view loads. Live ones (deltas, tools, turns, logs, previews) never reload anything. */
const RELOADING: ReadonlySet<ServerEvent['type']> = new Set<ServerEvent['type']>([
  'project.updated',
  'initiative.updated',
  'blueprint.updated',
  'task.updated',
  'inbox.updated',
  'context.updated',
  'studio.message',
  'sidechat.updated',
  'sidechat.message',
]);

export function reloadsProject(event: ServerEvent): boolean {
  return RELOADING.has(event.type);
}

function withActivity(state: LiveState, turnId: string, change: (a: TurnActivity) => TurnActivity): LiveState {
  const current = state.activity.get(turnId);
  if (!current) return state;
  const next = change(current);
  return next === current ? state : { ...state, activity: new Map(state.activity).set(turnId, next) };
}

/** Replaces the turn list, newest MAX_TURNS kept; activity follows it. */
function withTurns(state: LiveState, turns: readonly LiveTurn[], activity: ReadonlyMap<string, TurnActivity>): LiveState {
  const kept = turns.slice(-MAX_TURNS);
  return { ...state, turns: kept, activity: new Map(kept.map((t) => [t.turnId, activity.get(t.turnId) ?? JOINED])) };
}

function reduceEvent(state: LiveState, event: ServerEvent): LiveState {
  switch (event.type) {
    case 'studio.turn': {
      const { turn } = event;
      const others = state.turns.filter((t) => t.turnId !== turn.turnId);
      if (event.state === 'end') {
        return withTurns({ ...state, ended: [...state.ended, turn.turnId].slice(-MAX_ENDED) }, others, state.activity);
      }
      if (state.ended.includes(turn.turnId)) return state;
      return withTurns(state, [...others, { ...turn, projectId: event.projectId, since: state.seq }], new Map(state.activity).set(turn.turnId, STARTED));
    }
    case 'studio.delta':
      if (event.kind !== 'chat') return state;
      return withActivity(state, event.turnId, (a) =>
        a.text === null || a.replied || a.text.length >= MAX_TEXT ? a : { ...a, text: (a.text + event.delta).slice(0, MAX_TEXT) },
      );
    case 'studio.thought':
      return withActivity(state, event.turnId, (a) => {
        const so = a.thought ?? '';
        if (a.text === null || a.replied || so.length >= MAX_THOUGHT) return a;
        return { ...a, thought: (so + event.delta).slice(0, MAX_THOUGHT) };
      });
    case 'studio.tool':
      return withActivity(state, event.turnId, (a) => {
        if (event.phase === 'start') return a.tools.length >= MAX_TOOLS ? a : { ...a, tools: [...a.tools, event.name] };
        const at = a.tools.indexOf(event.name);
        return at < 0 ? a : { ...a, tools: a.tools.filter((_, i) => i !== at) };
      });
    case 'studio.message': {
      const { turnId } = event.message.meta;
      return typeof turnId === 'string' ? withActivity(state, turnId, () => ({ text: '', tools: [], replied: true })) : state;
    }
    default:
      return state;
  }
}

/** Live Studio turns of every project this client hears from. Pure. */
export function liveReducer(state: LiveState, action: LiveAction): LiveState {
  switch (action.type) {
    case 'event':
      return reduceEvent({ ...state, seq: state.seq + 1 }, action.event);
    case 'loaded': {
      const listed = action.turns.filter((t) => !state.ended.includes(t.turnId));
      const listedIds = new Set(listed.map((t) => t.turnId));
      // The list is the truth for this project, except for turns that started while it was loading.
      const kept = state.turns.filter((t) => t.projectId !== action.projectId || listedIds.has(t.turnId) || t.since > action.since);
      const known = new Set(kept.map((t) => t.turnId));
      const added = listed.filter((t) => !known.has(t.turnId)).map((t) => ({ ...t, projectId: action.projectId, since: state.seq }));
      if (added.length === 0 && kept.length === state.turns.length) return state;
      return withTurns(state, [...kept, ...added], state.activity);
    }
    case 'gap':
      return { ...state, activity: new Map([...state.activity].map(([id, a]) => [id, { ...JOINED, replied: a.replied }])) };
  }
}

/** The live state views read. Text arriving faster than the screen draws is shown once per `schedule`. */
export function createLiveStore(schedule: (run: () => void) => void) {
  let state = NO_LIVE;
  let scheduled = false;
  const { subscribe, emit } = createEmitter();
  const listeners = new Set<(event: ServerEvent) => void>();
  return {
    subscribe,
    get: () => state,
    dispatch(action: LiveAction): void {
      state = liveReducer(state, action);
      // Text and reasoning arriving faster than the screen draws are shown once per `schedule`.
      if (action.type !== 'event' || (action.event.type !== 'studio.delta' && action.event.type !== 'studio.thought')) emit();
      else if (!scheduled) {
        scheduled = true;
        schedule(() => {
          scheduled = false;
          emit();
        });
      }
      if (action.type === 'event') for (const listener of [...listeners]) listener(action.event);
    },
    /** Every server event, after it was applied. */
    onEvent(listener: (event: ServerEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
