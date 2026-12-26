import type { MessageDispatchHookContext } from '@get-bb/plugin-sdk';
import { modelKey } from './chain.ts';
import {
  type Armed,
  dropReturn,
  type ModelSetting,
  parseState,
  recordReturn,
  type SwitchRecord,
  type ThreadState,
} from './state.ts';
import { requestDataSchema, type Sdk, saveState } from './thread-data.ts';

export type ReturnOutcome =
  | { action: 'ignored'; reason: string }
  | { action: 'return'; from: string; to: string }
  | { action: 'error'; reason: string };

type EventArgs = Parameters<Sdk['threads']['events']['list']>[0];

const PAGE = 100;

function modelOf(key: string): string {
  return key.slice(key.indexOf(':') + 1);
}

function ownSwitches(state: ThreadState, threadId: string): SwitchRecord[] {
  if (state.switches.at(-1)?.mode !== 'retry') return [];
  return state.switches.filter((entry) => entry.mode === 'retry' && entry.threadId === threadId);
}

export function matchesSetting(expected: ModelSetting, actual: ModelSetting): boolean {
  return (
    expected.model === actual.model &&
    (expected.reasoningLevel === null || expected.reasoningLevel === actual.reasoningLevel)
  );
}

function armedBySwitch(
  state: ThreadState,
  threadId: string
): { at: number; on: ModelSetting } | null {
  if (state.armed !== undefined) return state.armed;
  const last = ownSwitches(state, threadId).at(-1);
  if (last === undefined) return null;
  return { at: last.at, on: { model: modelOf(last.to), reasoningLevel: null } };
}

async function compactedSince(sdk: Sdk, threadId: string, at: number): Promise<boolean> {
  const [latest] = await sdk.threads.events.list({
    threadId,
    types: ['thread/compacted'],
    order: 'desc',
    limit: '1',
  });
  return latest !== undefined && latest.createdAt > at;
}

async function armedFromHistory(
  sdk: Sdk,
  threadId: string,
  first: SwitchRecord,
  last: SwitchRecord
): Promise<Armed | null> {
  const args: EventArgs = {
    threadId,
    types: ['client/turn/requested'],
    order: 'desc',
    limit: PAGE,
  };
  let on: ModelSetting | null = null;
  let rows = await sdk.threads.events.list(args);
  while (rows.length > 0) {
    for (const row of rows) {
      const parsed = requestDataSchema.safeParse(row.data);
      if (!parsed.success) continue;
      const { model, reasoningLevel = null } = parsed.data.execution;
      if (row.createdAt >= last.at && model === modelOf(last.to)) on = { model, reasoningLevel };
      if (row.createdAt < first.at && model === modelOf(first.from)) {
        return on === null ? null : { at: last.at, on, preferred: { model, reasoningLevel } };
      }
    }
    const oldest = rows.at(-1);
    rows =
      oldest === undefined || rows.length < PAGE
        ? []
        : await sdk.threads.events.list({ ...args, beforeSeq: oldest.seq });
  }
  return null;
}

export async function readArmed(
  sdk: Sdk,
  threadId: string,
  state: ThreadState
): Promise<Armed | null> {
  if (state.armed !== undefined) return state.armed;
  const own = ownSwitches(state, threadId);
  const first = own[0];
  const last = own.at(-1);
  if (first === undefined || last === undefined) return null;
  return armedFromHistory(sdk, threadId, first, last);
}

function isSettled(status: string): boolean {
  return status === 'idle' || status === 'error';
}

export async function shouldHold(
  sdk: Sdk,
  context: Pick<
    MessageDispatchHookContext,
    'thread' | 'attempt' | 'requestedExecution' | 'queuedMessages'
  >
): Promise<boolean> {
  const { thread, attempt, requestedExecution, queuedMessages } = context;
  if (attempt !== 'start-turn' || !isSettled(thread.status) || queuedMessages.length > 1) {
    return false;
  }
  const { model, reasoningLevel } = requestedExecution;
  if (model === null) return false;
  const state = parseState(await sdk.threads.getPluginMetadata({ threadId: thread.id }));
  const armed = armedBySwitch(state, thread.id);
  if (armed === null || !matchesSetting(armed.on, { model, reasoningLevel })) return false;
  return compactedSince(sdk, thread.id, armed.at);
}

async function moveBack(
  sdk: Sdk,
  threadId: string,
  providerId: string,
  state: ThreadState,
  now: number
): Promise<ReturnOutcome> {
  const armed = await readArmed(sdk, threadId, state);
  const current = await sdk.threads.defaultExecutionOptions({ threadId });
  if (armed === null || current === null || !matchesSetting(armed.on, current)) {
    await saveState(sdk, threadId, dropReturn(state));
    const reason = armed === null ? 'no model to move back to' : 'the model was changed by hand';
    return { action: 'ignored', reason };
  }
  const { model, reasoningLevel } = armed.preferred;
  try {
    await sdk.threads.update({
      threadId,
      model,
      ...(reasoningLevel === null ? {} : { reasoningLevel }),
    });
  } catch (error) {
    await saveState(sdk, threadId, dropReturn(state));
    return { action: 'error', reason: `could not move back to ${model}: ${String(error)}` };
  }
  const entry = {
    at: now,
    threadId,
    from: modelKey(providerId, armed.on.model),
    fromReasoning: armed.on.reasoningLevel,
    to: modelKey(providerId, model),
    toReasoning: reasoningLevel,
  };
  await saveState(sdk, threadId, recordReturn(state, entry));
  return { action: 'return', from: entry.from, to: entry.to };
}

export async function returnAfterCompact(
  sdk: Sdk,
  threadId: string,
  held: boolean,
  now: number = Date.now()
): Promise<ReturnOutcome> {
  const state = parseState(await sdk.threads.getPluginMetadata({ threadId }));
  const armed = armedBySwitch(state, threadId);
  if (armed === null) return { action: 'ignored', reason: 'not on a fallback' };
  if (!(await compactedSince(sdk, threadId, armed.at))) {
    return { action: 'ignored', reason: 'not compacted since the last switch' };
  }
  const thread = await sdk.threads.get({ threadId });
  if (!isSettled(thread.status)) return { action: 'ignored', reason: 'a turn is running' };
  if (!held && (await sdk.threads.queuedMessages.list({ threadId })).length > 0) {
    return { action: 'ignored', reason: 'the next queued message moves it back' };
  }
  return moveBack(sdk, threadId, thread.providerId, state, now);
}

export async function moveHeldMessage(
  sdk: Sdk,
  threadId: string,
  queuedMessageId: string
): Promise<void> {
  const state = parseState(await sdk.threads.getPluginMetadata({ threadId }));
  const last = state.returns.at(-1);
  if (last === undefined || state.switches.some((entry) => entry.at > last.at)) return;
  const rows = await sdk.threads.queuedMessages.list({ threadId });
  const row = rows.find((candidate) => candidate.id === queuedMessageId);
  const from = { model: modelOf(last.from), reasoningLevel: last.fromReasoning };
  if (row === undefined || !matchesSetting(from, row)) return;
  await sdk.threads.queuedMessages.update({
    threadId,
    queuedMessageId,
    expectedUpdatedAt: row.updatedAt,
    model: modelOf(last.to),
    ...(last.toReasoning === null ? {} : { reasoningLevel: last.toReasoning }),
  });
}
