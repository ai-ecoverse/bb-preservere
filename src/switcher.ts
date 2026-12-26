import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  type CatalogLookup,
  type Chain,
  type Current,
  currentOption,
  type ModelOption,
  modelKey,
  nextTarget,
  reasoningFor,
  selectChain,
  type Target,
  type Tried,
  triedAfterFailure,
} from './chain.ts';
import { type DetectOptions, isContentFiltered } from './detect.ts';
import { matchesSetting, readArmed } from './returner.ts';
import {
  type Armed,
  parseState,
  recordHandled,
  recordSwitch,
  type ThreadState,
  toMetadata,
} from './state.ts';
import { requestDataSchema, type Sdk, saveState } from './thread-data.ts';

export interface Config {
  enabled: boolean;
  chains: readonly Chain[];
  detect: DetectOptions;
  handoff: boolean;
  holdMs: number;
}

export type Outcome =
  | { action: 'ignored'; reason: string }
  | { action: 'exhausted'; reason: string }
  | { action: 'retry'; from: string; to: string; queuedMessageId: string | null }
  | { action: 'handoff'; from: string; to: string; threadId: string }
  | { action: 'error'; reason: string };

export interface Execution {
  model: string;
  reasoningLevel: string | null;
  permissionMode: string | null;
}

const PERMISSION_MODES = ['accept-edits', 'auto', 'full'] as const;

const errorDataSchema = z.object({
  message: z.string().catch(''),
  detail: z.string().nullish(),
  code: z.string().nullish(),
});

const modelSchema = z.object({
  model: z.string(),
  displayName: z.string().catch(''),
  defaultReasoningEffort: z.string().nullish(),
  supportedReasoningEfforts: z
    .array(z.object({ reasoningEffort: z.string() }))
    .catch([])
    .default([]),
});

interface EventRow {
  type: string;
  turnId?: string | null;
  data: unknown;
}

function describeError(row: EventRow): string | null {
  const parsed = errorDataSchema.safeParse(row.data);
  if (!parsed.success) return null;
  return [parsed.data.message, parsed.data.detail, parsed.data.code]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' — ');
}

export async function readErrorText(
  sdk: Sdk,
  threadId: string,
  turnId: string | null
): Promise<string | null> {
  const rows: readonly EventRow[] = await sdk.threads.events.list({
    threadId,
    types: ['provider/error', 'system/error'],
    order: 'desc',
    limit: '5',
  });
  const matching = rows.filter(
    (row) => turnId === null || row.turnId == null || row.turnId === turnId
  );
  const texts = matching.map(describeError).filter((text): text is string => text !== null);
  return texts.length === 0 ? null : texts.join('\n');
}

export async function readExecution(
  sdk: Sdk,
  threadId: string,
  requestId: string
): Promise<Execution | null> {
  const rows: readonly EventRow[] = await sdk.threads.events.list({
    threadId,
    types: ['client/turn/requested'],
    order: 'desc',
    limit: '25',
  });
  const parsed = rows
    .map((row) => requestDataSchema.safeParse(row.data))
    .flatMap((result) => (result.success ? [result.data] : []));
  const found = parsed.find((data) => data.requestId === requestId) ?? parsed[0];
  if (found === undefined) return null;
  return {
    model: found.execution.model,
    reasoningLevel: found.execution.reasoningLevel ?? null,
    permissionMode: found.execution.permissionMode ?? null,
  };
}

export function toOptions(providerId: string, models: unknown): ModelOption[] {
  const list = z.array(z.unknown()).catch([]).parse(models);
  return list.flatMap((item) => {
    const parsed = modelSchema.safeParse(item);
    if (!parsed.success) return [];
    return [
      {
        providerId,
        model: parsed.data.model,
        displayName: parsed.data.displayName || parsed.data.model,
        reasoningLevels: parsed.data.supportedReasoningEfforts.map(
          (effort) => effort.reasoningEffort
        ),
        defaultReasoningLevel: parsed.data.defaultReasoningEffort ?? null,
      },
    ];
  });
}

export function catalogLookup(
  sdk: Sdk,
  environmentId: string | null,
  allowed: (providerId: string) => boolean
): CatalogLookup {
  const cache = new Map<string, Promise<readonly ModelOption[]>>();
  return (providerId) => {
    if (!allowed(providerId)) return Promise.resolve([]);
    let pending = cache.get(providerId);
    if (pending === undefined) {
      const args = environmentId === null ? { providerId } : { providerId, environmentId };
      pending = sdk.providers.models(args).then(
        (result) => toOptions(providerId, result.models),
        () => []
      );
      cache.set(providerId, pending);
    }
    return pending;
  };
}

export async function availableProviders(sdk: Sdk, handoff: boolean): Promise<string[]> {
  if (!handoff) return [];
  const providers = await sdk.providers.list();
  return providers.filter((provider) => provider.available).map((provider) => provider.id);
}

function label(option: ModelOption): string {
  return `${option.providerId} · ${option.displayName}`;
}

interface Plan {
  sdk: Sdk;
  event: PluginTurnFailedEvent;
  config: Config;
  thread: Awaited<ReturnType<Sdk['threads']['get']>>;
  execution: Execution;
  from: ModelOption;
  target: Target;
  tried: Tried;
  state: ThreadState;
  now: number;
}

function switchRecord(plan: Plan, mode: 'retry' | 'handoff', threadId: string) {
  return {
    at: plan.now,
    from: modelKey(plan.from.providerId, plan.from.model),
    to: modelKey(plan.target.option.providerId, plan.target.option.model),
    mode,
    threadId,
  };
}

async function armReturn(plan: Plan, reasoningLevel: string | null): Promise<Armed> {
  const left = { model: plan.execution.model, reasoningLevel: plan.execution.reasoningLevel };
  const earlier = await readArmed(plan.sdk, plan.event.threadId, plan.state);
  return {
    at: plan.now,
    on: { model: plan.target.option.model, reasoningLevel },
    preferred: earlier !== null && matchesSetting(earlier.on, left) ? earlier.preferred : left,
  };
}

async function switchModel(plan: Plan): Promise<Outcome> {
  const { sdk, event, target } = plan;
  const threadId = event.threadId;
  const reasoningLevel = reasoningFor(target.option, plan.execution.reasoningLevel);
  const execution = {
    model: target.option.model,
    ...(reasoningLevel === null ? {} : { reasoningLevel }),
  };
  const armed = await armReturn(plan, reasoningLevel);
  await sdk.threads.update({ threadId, ...execution });
  const result = await sdk.threads.retry({
    threadId,
    turnRequestId: event.requestId,
    sendAt: plan.now + plan.config.holdMs,
    reason: `Content filter on ${label(plan.from)}; switching to ${label(target.option)}`,
  });
  let queuedMessageId: string | null = null;
  if (result.delivery === 'queued') {
    queuedMessageId = result.queuedMessageId;
    const rows = await sdk.threads.queuedMessages.list({ threadId });
    const row = rows.find((candidate) => candidate.id === queuedMessageId);
    if (row === undefined)
      throw new Error(`queued retry ${queuedMessageId} disappeared before it could switch models`);
    await sdk.threads.queuedMessages.update({
      threadId,
      queuedMessageId,
      expectedUpdatedAt: row.updatedAt,
      ...execution,
      sendAt: null,
    });
  }
  await saveState(
    sdk,
    threadId,
    recordSwitch(plan.state, plan.tried, switchRecord(plan, 'retry', threadId), armed)
  );
  return { action: 'retry', from: label(plan.from), to: label(target.option), queuedMessageId };
}

function permissionMode(value: string | null): (typeof PERMISSION_MODES)[number] | null {
  return PERMISSION_MODES.find((mode) => mode === value) ?? null;
}

export function handoffText(
  threadId: string,
  from: string
): { text: string; start: number; end: number } {
  const mention = `@thread:${threadId}`;
  const lead = 'Continue from ';
  return {
    text: `${lead}${mention}\n\nThat thread stopped because the content filter of ${from} blocked its last turn. Read it for context and do the rest of its task here. Leave that thread alone: do not retry it, resume it or send it messages.`,
    start: lead.length,
    end: lead.length + mention.length,
  };
}

async function handoff(plan: Plan): Promise<Outcome> {
  const { sdk, event, target, thread } = plan;
  const reasoningLevel = reasoningFor(target.option, plan.execution.reasoningLevel);
  const mode = permissionMode(plan.execution.permissionMode);
  const prompt = handoffText(event.threadId, label(plan.from));
  const record = switchRecord(plan, 'handoff', event.threadId);
  const seeded = recordSwitch(
    { ...plan.state, handled: [], returnCount: 0, returns: [], sourceThreadId: event.threadId },
    plan.tried,
    record,
    null
  );
  const spawned = await sdk.threads.spawn({
    projectId: thread.projectId,
    providerId: target.option.providerId,
    model: target.option.model,
    ...(reasoningLevel === null ? {} : { reasoningLevel }),
    ...(mode === null ? {} : { permissionMode: mode }),
    environment:
      thread.environmentId === null
        ? { type: 'project-default' }
        : { type: 'reuse', environmentId: thread.environmentId },
    ...(thread.parentThreadId === null ? {} : { parentThreadId: thread.parentThreadId }),
    ...(thread.sectionId === null ? {} : { sectionId: thread.sectionId }),
    input: [
      {
        type: 'text',
        text: prompt.text,
        mentions: [
          {
            start: prompt.start,
            end: prompt.end,
            resource: {
              kind: 'thread',
              projectId: thread.projectId,
              threadId: event.threadId,
              label: thread.title ?? thread.titleFallback ?? event.threadId,
            },
          },
        ],
      },
    ],
    pluginMetadata: toMetadata(seeded),
  });
  const handed = recordSwitch(plan.state, plan.tried, { ...record, threadId: spawned.id }, null);
  await saveState(sdk, event.threadId, handed);
  return {
    action: 'handoff',
    from: label(plan.from),
    to: label(target.option),
    threadId: spawned.id,
  };
}

async function decide(
  sdk: Sdk,
  event: PluginTurnFailedEvent,
  config: Config,
  state: ThreadState,
  now: number
): Promise<Outcome> {
  const thread = await sdk.threads.get({ threadId: event.threadId });
  const execution = await readExecution(sdk, event.threadId, event.requestId);
  if (execution === null)
    return { action: 'ignored', reason: 'no model recorded for the failed turn' };
  const current: Current = { providerId: thread.providerId, model: execution.model };
  const catalog = catalogLookup(
    sdk,
    thread.environmentId,
    (providerId) => config.handoff || providerId === current.providerId
  );
  const from = currentOption(current, await catalog(current.providerId));
  if (state.tried.includes(modelKey(from.providerId, from.model))) {
    return { action: 'ignored', reason: `already switched away from ${label(from)}` };
  }
  const chain = selectChain(config.chains, from);
  if (chain === null) return { action: 'ignored', reason: 'no preference chain configured' };
  const tried = triedAfterFailure(from, {
    models: new Set(state.tried),
    families: new Set(state.families),
  });
  const providers = await availableProviders(sdk, config.handoff);
  const target = await nextTarget(chain, current, tried, providers, catalog);
  if (target === null) {
    await saveState(sdk, event.threadId, {
      ...state,
      tried: [...tried.models],
      families: [...tried.families],
    });
    return {
      action: 'exhausted',
      reason: `every model in the chain after ${label(from)} was tried or is unavailable`,
    };
  }
  const plan: Plan = { sdk, event, config, thread, execution, from, target, tried, state, now };
  return target.option.providerId === current.providerId ? switchModel(plan) : handoff(plan);
}

export async function handleTurnFailed(
  bb: Pick<BbPluginApi, 'sdk'>,
  event: PluginTurnFailedEvent,
  config: Config,
  now: number = Date.now()
): Promise<Outcome> {
  if (!config.enabled) return { action: 'ignored', reason: 'disabled' };
  const sdk = bb.sdk;
  const text = await readErrorText(sdk, event.threadId, event.turnId);
  const filtered = isContentFiltered(
    { category: event.errorInfo?.category ?? null, text },
    config.detect
  );
  if (!filtered) return { action: 'ignored', reason: 'not a content filter error' };
  const stored = parseState(await sdk.threads.getPluginMetadata({ threadId: event.threadId }));
  if (stored.handled.includes(event.requestId))
    return { action: 'ignored', reason: 'already handled' };
  const state = recordHandled(stored, event.requestId);
  await saveState(sdk, event.threadId, state);
  try {
    return await decide(sdk, event, config, state, now);
  } catch (error) {
    return { action: 'error', reason: error instanceof Error ? error.message : String(error) };
  }
}
