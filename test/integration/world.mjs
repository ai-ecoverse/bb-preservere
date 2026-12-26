import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makeThreadResponse,
  makeTurnFailedEvent,
} from '@get-bb/plugin-sdk/testing';
import plugin from '../../server.ts';
import { fromText } from '../../src/store.ts';

function model(id, displayName, efforts = ['low', 'medium', 'high'], fallback = 'medium') {
  return {
    id,
    model: id,
    displayName,
    description: displayName,
    isDefault: false,
    defaultReasoningEffort: fallback,
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
      reasoningEffort,
      description: reasoningEffort,
    })),
  };
}

export const CATALOGS = {
  pi: [
    model('amazon-bedrock/anthropic.claude-opus-4-5-20251101-v1:0', 'Claude Opus 4.5'),
    model('amazon-bedrock/anthropic.claude-opus-5-6', 'Claude Opus 5.6'),
    model('amazon-bedrock/global.anthropic.claude-opus-5-6', 'Claude Opus 5.6 (Global)'),
    model('amazon-bedrock/us.anthropic.claude-opus-5-6', 'Claude Opus 5.6 (US)'),
    model('amazon-bedrock/global.openai.gpt-6-astra', 'GPT-6 Astra (Global)'),
    model('amazon-bedrock/openai.gpt-6.2-astra', 'GPT-6.2 Astra'),
    model('amazon-bedrock/global.openai.gpt-6.2-astra', 'GPT-6.2 Astra (Global)'),
    model('amazon-bedrock/us.openai.gpt-6.2-astra', 'GPT-6.2 Astra (US)'),
    model(
      'amazon-bedrock/global.xai.grok-4.7',
      'Grok 4.7 (Global)',
      ['none', 'low', 'high'],
      'low'
    ),
  ],
  codex: [model('gpt-6.2-astra', 'GPT-6.2 Astra'), model('gpt-6-astra', 'GPT-6 Astra')],
  'claude-code': [model('claude-opus-5-6', 'Opus 5.6'), model('claude-opus-5', 'Opus 5')],
  'acp-grok': [model('grok-4.7-build-fast', 'Grok 4.7 Fast'), model('grok-4.7', 'Grok 4.7')],
};

export const NAMES = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  'acp-grok': 'Grok Build',
};

export const FILTERED = 'Provider stopped with: content_filtered';

export function createWorld({
  settings: allSettings = {},
  catalogs = CATALOGS,
  available = Object.keys(catalogs),
} = {}) {
  const { chains, ...settings } = allSettings;
  const threads = new Map();
  const events = new Map();
  const metadata = new Map();
  const queue = new Map();
  let sequence = 0;
  let spawned = 0;
  let clock = 1_000;
  let time = 0;

  function addEvent(threadId, type, data, turnId = null) {
    sequence += 1;
    time = Math.max(Date.now(), time + 1);
    const list = events.get(threadId) ?? [];
    list.push({
      id: `evt_${sequence}`,
      threadId,
      type,
      turnId,
      seq: sequence,
      data,
      createdAt: time,
    });
    events.set(threadId, list);
  }

  function addThread({
    id,
    providerId,
    model,
    reasoningLevel = 'high',
    permissionMode = 'full',
    ...rest
  }) {
    threads.set(
      id,
      makeThreadResponse({ id, providerId, environmentId: 'env_1', projectId: 'proj_1', ...rest })
    );
    addEvent(id, 'client/turn/requested', {
      requestId: `req_${id}_1`,
      execution: { model, reasoningLevel, permissionMode, serviceTier: 'default' },
    });
    return `req_${id}_1`;
  }

  function fail(
    threadId,
    { detail = FILTERED, category = 'unknown', requestId, turnId = `turn_${sequence}` } = {}
  ) {
    addEvent(
      threadId,
      'provider/error',
      { message: 'Provider error', detail, errorInfo: { category } },
      turnId
    );
    const request =
      requestId ??
      [...(events.get(threadId) ?? [])]
        .reverse()
        .find((row) => row.type === 'client/turn/requested')?.data.requestId;
    return makeTurnFailedEvent({
      threadId,
      requestId: request,
      turnId,
      errorInfo: { category, providerCode: null, httpStatusCode: null },
      inputAccepted: true,
    });
  }

  function listEvents({ threadId, types, order = 'asc', limit, beforeSeq = Infinity }) {
    const rows = (events.get(threadId) ?? []).filter(
      (row) => row.seq < beforeSeq && (types === undefined || types.includes(row.type))
    );
    const ordered = order === 'desc' ? [...rows].reverse() : rows;
    return Promise.resolve(limit === undefined ? ordered : ordered.slice(0, Number(limit)));
  }

  function lastExecution(threadId) {
    return [...(events.get(threadId) ?? [])]
      .reverse()
      .find((row) => row.type === 'client/turn/requested')?.data.execution;
  }

  function effectiveExecution(threadId) {
    const { model, reasoningLevel } = threads.get(threadId);
    const last = lastExecution(threadId);
    return {
      model: model ?? last.model,
      reasoningLevel: reasoningLevel ?? last.reasoningLevel,
      permissionMode: 'full',
      serviceTier: 'default',
    };
  }

  function setStatus(threadId, status) {
    threads.set(threadId, { ...threads.get(threadId), status });
  }

  function start(threadId, execution) {
    setStatus(threadId, 'active');
    addEvent(threadId, 'client/turn/requested', {
      requestId: `req_${threadId}_turn_${sequence}`,
      execution,
    });
  }

  async function idle(threadId) {
    setStatus(threadId, 'idle');
    return harness.behavior.emitThreadEvent('thread.idle', {
      thread: threads.get(threadId),
      lastAssistantText: null,
    });
  }

  async function dispatch(threadId, execution, row) {
    const decision = await harness.inspection.registrations.hooks['message.dispatch'](
      makeMessageDispatchHookContext({
        thread: threads.get(threadId),
        attempt: 'start-turn',
        requestedExecution: { providerId: threads.get(threadId).providerId, ...execution },
        queuedMessages: row === undefined ? [] : [row],
      })
    );
    if (decision.action === 'proceed') {
      if (row !== undefined) queue.delete(row.id);
      start(threadId, execution);
      return decision;
    }
    clock += 1;
    const entry = makeQueueEntry({
      ...row,
      id: row?.id ?? `qm_${clock}`,
      threadId,
      updatedAt: clock,
      model: execution.model,
      reasoningLevel: execution.reasoningLevel,
      waitingOn: { kind: 'plugin', pluginId: 'preservere', reason: decision.reason },
    });
    queue.set(entry.id, entry);
    await harness.behavior.emitThreadEvent('message.queued', { entry });
    return decision;
  }

  function redispatch(threadId) {
    const row = [...queue.values()].find((candidate) => candidate.threadId === threadId);
    return dispatch(
      threadId,
      { ...effectiveExecution(threadId), model: row.model, reasoningLevel: row.reasoningLevel },
      row
    );
  }

  function retry({ threadId, turnRequestId, sendAt, reason }) {
    const thread = threads.get(threadId);
    const execution = [...(events.get(threadId) ?? [])]
      .reverse()
      .find((row) => row.type === 'client/turn/requested' && row.data.requestId === turnRequestId)
      ?.data.execution;
    clock += 1;
    const id = `qm_${clock}`;
    queue.set(id, {
      id,
      threadId,
      updatedAt: clock,
      sendAt,
      reason,
      model: execution?.model ?? thread.model,
      reasoningLevel: execution?.reasoningLevel ?? null,
      payload: { kind: 'retry', retryOfTurnRequestId: turnRequestId, attempt: 2, reason },
    });
    return Promise.resolve({
      ok: true,
      delivery: 'queued',
      turnRequestId,
      attempt: 2,
      queuedMessageId: id,
      waitingOn: { kind: 'scheduled' },
      sendAt,
    });
  }

  function updateQueued({ threadId, queuedMessageId, expectedUpdatedAt, sendAt, ...execution }) {
    const row = queue.get(queuedMessageId);
    if (row === undefined || row.threadId !== threadId)
      return Promise.reject(new Error('Queued message not found'));
    if (row.updatedAt !== expectedUpdatedAt)
      return Promise.reject(new Error('Queued message changed since editing began'));
    clock += 1;
    Object.assign(row, execution, { updatedAt: clock });
    if (sendAt === null) {
      queue.delete(queuedMessageId);
      addEvent(threadId, 'client/turn/requested', {
        requestId: `req_${threadId}_${clock}`,
        execution: {
          model: row.model,
          reasoningLevel: row.reasoningLevel,
          permissionMode: 'full',
          serviceTier: 'default',
        },
      });
    }
    return Promise.resolve(row);
  }

  function spawn(args) {
    spawned += 1;
    const id = `thr_spawned_${spawned}`;
    const thread = makeThreadResponse({
      id,
      providerId: args.providerId,
      projectId: args.projectId,
      environmentId: args.environment.environmentId ?? null,
      parentThreadId: args.parentThreadId ?? null,
    });
    threads.set(id, thread);
    metadata.set(id, structuredClone(args.pluginMetadata ?? {}));
    addEvent(id, 'client/turn/requested', {
      requestId: `req_${id}_1`,
      execution: {
        model: args.model,
        reasoningLevel: args.reasoningLevel ?? null,
        permissionMode: args.permissionMode ?? null,
      },
    });
    return Promise.resolve(thread);
  }

  const { bb, harness } = createFakePluginHost({
    pluginId: 'preservere',
    settings,
    sdk: {
      threads: {
        get: ({ threadId }) => {
          const thread = threads.get(threadId);
          return thread
            ? Promise.resolve(thread)
            : Promise.reject(new Error(`thread ${threadId} not found`));
        },
        update: ({ threadId, ...patch }) => {
          const thread = { ...threads.get(threadId), ...patch };
          threads.set(threadId, thread);
          return Promise.resolve(thread);
        },
        defaultExecutionOptions: ({ threadId }) => Promise.resolve(effectiveExecution(threadId)),
        retry,
        spawn,
        getPluginMetadata: ({ threadId }) =>
          Promise.resolve(structuredClone(metadata.get(threadId) ?? {})),
        updatePluginMetadata: ({ threadId, set = {}, remove = [] }) => {
          const next = { ...(metadata.get(threadId) ?? {}), ...structuredClone(set) };
          for (const key of remove) delete next[key];
          metadata.set(threadId, next);
          return Promise.resolve(structuredClone(next));
        },
        events: { list: listEvents },
        queuedMessages: {
          list: ({ threadId }) =>
            Promise.resolve([...queue.values()].filter((row) => row.threadId === threadId)),
          update: updateQueued,
        },
      },
      providers: {
        list: () =>
          Promise.resolve(
            Object.keys(catalogs).map((id) => ({
              id,
              displayName: NAMES[id] ?? id,
              available: available.includes(id),
            }))
          ),
        models: ({ providerId }) =>
          catalogs[providerId]
            ? Promise.resolve({
                models: catalogs[providerId],
                providers: [],
                selectedOnlyModels: [],
                modelLoadError: null,
              })
            : Promise.reject(new Error(`unknown provider ${providerId}`)),
      },
    },
  });

  return {
    bb,
    harness,
    threads,
    metadata,
    queue,
    addThread,
    addEvent,
    fail,
    async load() {
      if (chains !== undefined) await bb.storage.kv.set('chains', fromText(chains));
      await plugin(bb);
    },
    lastExecution,
    effectiveExecution,
    setStatus,
    idle,
    dispatch,
    redispatch,
    send: (threadId) => dispatch(threadId, effectiveExecution(threadId)),
    calls(path) {
      return harness.inspection.sdk.callsTo(path);
    },
  };
}
