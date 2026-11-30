import { z } from 'zod';

export const HANDLED_LIMIT = 50;
export const SWITCH_LIMIT = 50;

const switchSchema = z.object({
  at: z.number(),
  from: z.string(),
  to: z.string(),
  mode: z.enum(['retry', 'handoff']),
  threadId: z.string(),
});

const stateSchema = z.object({
  tried: z.array(z.string()).catch([]),
  families: z.array(z.string()).catch([]),
  handled: z.array(z.string()).catch([]),
  switches: z.array(switchSchema).catch([]),
  sourceThreadId: z.string().nullable().catch(null),
});

export type SwitchRecord = z.infer<typeof switchSchema>;
export type ThreadState = z.infer<typeof stateSchema>;

export function emptyState(): ThreadState {
  return { tried: [], families: [], handled: [], switches: [], sourceThreadId: null };
}

export function parseState(value: unknown): ThreadState {
  const input = typeof value === 'object' && value !== null ? value : {};
  const parsed = stateSchema.safeParse({ ...emptyState(), ...input });
  return parsed.success ? parsed.data : emptyState();
}

function tail<T>(items: readonly T[], limit: number): T[] {
  return items.slice(Math.max(0, items.length - limit));
}

export function recordHandled(state: ThreadState, requestId: string): ThreadState {
  if (state.handled.includes(requestId)) return state;
  return { ...state, handled: tail([...state.handled, requestId], HANDLED_LIMIT) };
}

export function recordSwitch(
  state: ThreadState,
  tried: { models: ReadonlySet<string>; families: ReadonlySet<string> },
  entry: SwitchRecord
): ThreadState {
  return {
    ...state,
    tried: [...tried.models],
    families: [...tried.families],
    switches: tail([...state.switches, entry], SWITCH_LIMIT),
  };
}

export function toMetadata(
  state: ThreadState
): Record<string, string[] | SwitchRecord[] | string | null> {
  return {
    tried: state.tried,
    families: state.families,
    handled: state.handled,
    switches: state.switches,
    sourceThreadId: state.sourceThreadId,
  };
}
