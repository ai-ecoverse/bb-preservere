import { z } from 'zod';

export const HANDLED_LIMIT = 50;
export const SWITCH_LIMIT = 50;
export const RETURN_LIMIT = 10;

const switchSchema = z.object({
  at: z.number(),
  from: z.string(),
  to: z.string(),
  mode: z.enum(['retry', 'handoff']),
  threadId: z.string(),
});

const settingSchema = z.object({ model: z.string(), reasoningLevel: z.string().nullable() });

const armedSchema = z.object({ at: z.number(), on: settingSchema, preferred: settingSchema });

const returnSchema = z.object({
  at: z.number(),
  from: z.string(),
  fromReasoning: z.string().nullable(),
  to: z.string(),
  toReasoning: z.string().nullable(),
  threadId: z.string(),
});

const stateSchema = z.object({
  tried: z.array(z.string()).catch([]),
  families: z.array(z.string()).catch([]),
  handled: z.array(z.string()).catch([]),
  switches: z.array(switchSchema).catch([]),
  armed: armedSchema.nullable().optional().catch(null),
  returnCount: z.number().catch(0),
  returns: z.array(returnSchema).catch([]),
  sourceThreadId: z.string().nullable().catch(null),
});

export type SwitchRecord = z.infer<typeof switchSchema>;
export type ModelSetting = z.infer<typeof settingSchema>;
export type Armed = z.infer<typeof armedSchema>;
export type ReturnRecord = z.infer<typeof returnSchema>;
export type ThreadState = z.infer<typeof stateSchema>;

export function emptyState(): ThreadState {
  return {
    tried: [],
    families: [],
    handled: [],
    switches: [],
    armed: null,
    returnCount: 0,
    returns: [],
    sourceThreadId: null,
  };
}

export function parseState(value: unknown): ThreadState {
  const input = typeof value === 'object' && value !== null ? value : {};
  const parsed = stateSchema.safeParse({ ...emptyState(), armed: undefined, ...input });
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
  entry: SwitchRecord,
  armed: Armed | null
): ThreadState {
  return {
    ...state,
    tried: [...tried.models],
    families: [...tried.families],
    switches: tail([...state.switches, entry], SWITCH_LIMIT),
    armed,
  };
}

export function dropReturn(state: ThreadState): ThreadState {
  return { ...state, armed: null };
}

export function recordReturn(state: ThreadState, entry: ReturnRecord): ThreadState {
  return {
    ...state,
    tried: [],
    families: [],
    armed: null,
    returnCount: state.returnCount + 1,
    returns: tail([...state.returns, entry], RETURN_LIMIT),
  };
}

export function toMetadata(
  state: ThreadState
): Record<string, string[] | SwitchRecord[] | ReturnRecord[] | Armed | string | number | null> {
  return {
    tried: state.tried,
    families: state.families,
    handled: state.handled,
    switches: state.switches,
    ...(state.armed === undefined ? {} : { armed: state.armed }),
    returnCount: state.returnCount,
    returns: state.returns,
    sourceThreadId: state.sourceThreadId,
  };
}
