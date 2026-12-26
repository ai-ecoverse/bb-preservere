import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { cliCommand, defineCli, PluginCliError } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { type Chain, type Current, resolveEntry } from './src/chain.ts';
import { compilePattern, DEFAULT_FILTER_PATTERN, isValidPattern } from './src/detect.ts';
import {
  moveHeldMessage,
  type ReturnOutcome,
  returnAfterCompact,
  shouldHold,
} from './src/returner.ts';
import { emptyState, parseState, toMetadata } from './src/state.ts';
import { fromText, readStored, toChains, toText, writeStored } from './src/store.ts';
import {
  availableProviders,
  type Config,
  catalogLookup,
  handleTurnFailed,
  type Outcome,
  readExecution,
} from './src/switcher.ts';
import { buildView, rpcContract } from './src/view.ts';

export { rpcContract };

export const HOLD_MS = 10 * 60 * 1000;
export const RECHECK_MS = 1000;

function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    enabled: { type: 'boolean', label: 'Switch models on content filter errors', default: true },
    handoff: {
      type: 'boolean',
      label: 'Hand off to a new thread when the next model needs another provider',
      default: true,
    },
    returnAfterCompact: {
      type: 'boolean',
      label: 'Move back to the preferred model after compacting',
      description:
        'Once a thread that was switched compacts, its next turn runs on the model and reasoning level it had before the first switch. A model you picked by hand since then stays.',
      default: true,
    },
    policyCategory: {
      type: 'boolean',
      label: 'Treat every failure the provider classifies as policy as a content filter error',
      default: true,
    },
    filterPattern: {
      type: 'string',
      label: 'Content filter pattern',
      description: 'Case-insensitive regular expression matched against the provider error text.',
      experimental_schema: z.string().refine(isValidPattern, 'Not a valid regular expression'),
      default: DEFAULT_FILTER_PATTERN,
    },
  });
}

type Settings = ReturnType<typeof defineSettings>;

type Kv = BbPluginApi['storage']['kv'];

export async function readConfig(settings: Settings, kv: Kv): Promise<Config> {
  const values = await settings.get();
  return {
    enabled: values.enabled,
    chains: toChains(await readStored(kv)),
    detect: {
      pattern: compilePattern(values.filterPattern),
      policyCategory: values.policyCategory,
    },
    handoff: values.handoff,
    holdMs: HOLD_MS,
  };
}

export function describeOutcome(threadId: string, outcome: Outcome | ReturnOutcome): string {
  switch (outcome.action) {
    case 'return':
      return `${threadId}: compacted, moved back from ${outcome.from} to ${outcome.to}`;
    case 'retry':
      return `${threadId}: content filter on ${outcome.from}, retrying on ${outcome.to}`;
    case 'handoff':
      return `${threadId}: content filter on ${outcome.from}, handed off to ${outcome.threadId} on ${outcome.to}`;
    default:
      return `${threadId}: ${outcome.action}, ${outcome.reason}`;
  }
}

function requireThread(threadId: string | undefined, contextThreadId: string | undefined): string {
  const resolved = threadId ?? contextThreadId;
  if (resolved === undefined) {
    throw new PluginCliError('no thread given', {
      code: 'thread_required',
      hint: 'Pass a thread id, such as `bb preservere status thr_abc123`.',
    });
  }
  return resolved;
}

function formatChain(chain: Chain, lines: readonly string[]): string {
  return chain.map((entry, index) => `  ${entry.raw} → ${lines[index]}`).join('\n');
}

async function resolveChains(
  bb: BbPluginApi,
  config: Config,
  threadId: string | undefined
): Promise<string> {
  const thread = threadId === undefined ? null : await bb.sdk.threads.get({ threadId });
  const execution = thread === null ? null : await readExecution(bb.sdk, thread.id, '');
  const providerId = thread?.providerId ?? 'pi';
  const current: Current = { providerId, model: execution?.model ?? '' };
  const catalog = catalogLookup(
    bb.sdk,
    thread?.environmentId ?? null,
    (id) => config.handoff || id === providerId
  );
  const providers = await availableProviders(bb.sdk, config.handoff);
  const blocks: string[] = [];
  for (const chain of config.chains) {
    const lines: string[] = [];
    for (const entry of chain) {
      const option = await resolveEntry(entry, current, providers, catalog);
      lines.push(option === null ? 'not available' : `${option.providerId}:${option.model}`);
    }
    blocks.push(formatChain(chain, lines));
  }
  const from = current.model.length === 0 ? providerId : `${providerId}:${current.model}`;
  return `Resolved from ${from}${config.handoff ? '' : ' (handoff off)'}:\n${blocks.join('\n\n')}\n`;
}

const CHANGED = 'chains-changed';

async function saveChains(bb: BbPluginApi, chains: string[][]) {
  const stored = await writeStored(bb.storage.kv, chains);
  bb.realtime.publish(CHANGED, null);
  return stored;
}

function chainCommands(bb: BbPluginApi) {
  return {
    chains: cliCommand({
      summary: 'Print the preference chains, one per line',
      async run() {
        const stored = await readStored(bb.storage.kv);
        return { exitCode: 0, stdout: `${toText(stored)}\n` };
      },
    }),
    'chains set': cliCommand({
      summary: 'Replace the preference chains',
      positionals: [
        {
          name: 'chains',
          description:
            'Chains separated by newlines or ;, entries by ->, such as "opus-5.6 -> pi:amazon-bedrock/global.xai.grok-4.7"',
          required: true,
        },
      ],
      async run(input) {
        const parsed = fromText(input.positionals.chains);
        if (parsed.length === 0) {
          throw new PluginCliError('no chain given', {
            code: 'chains_required',
            hint: 'Pass at least one model, such as `bb preservere chains set "opus-5.6 -> grok-4.7"`.',
          });
        }
        const stored = await saveChains(bb, parsed);
        return { exitCode: 0, stdout: `${toText(stored)}\n` };
      },
    }),
  };
}

function threadCommands(bb: BbPluginApi, settings: Settings) {
  const thread = { name: 'thread', description: 'Thread id; defaults to the calling thread' };
  return {
    status: cliCommand({
      summary: "Show a thread's tried models, switches and returns",
      positionals: [thread],
      async run(input, ctx) {
        const threadId = requireThread(input.positionals.thread, ctx.threadId);
        const state = parseState(await bb.sdk.threads.getPluginMetadata({ threadId }));
        return { exitCode: 0, stdout: `${JSON.stringify(toMetadata(state), null, 2)}\n` };
      },
    }),
    reset: cliCommand({
      summary: 'Forget which models a thread has tried',
      positionals: [thread],
      async run(input, ctx) {
        const threadId = requireThread(input.positionals.thread, ctx.threadId);
        await bb.sdk.threads.updatePluginMetadata({ threadId, set: toMetadata(emptyState()) });
        return { exitCode: 0, stdout: `${threadId}: tried models cleared\n` };
      },
    }),
    resolve: cliCommand({
      summary: 'Show which provider and model each chain entry resolves to',
      positionals: [thread],
      async run(input, ctx) {
        const config = await readConfig(settings, bb.storage.kv);
        const threadId = input.positionals.thread ?? ctx.threadId;
        return { exitCode: 0, stdout: await resolveChains(bb, config, threadId) };
      },
    }),
  };
}

function logOutcome(bb: BbPluginApi, threadId: string, outcome: Outcome | ReturnOutcome): void {
  const message = describeOutcome(threadId, outcome);
  if (outcome.action === 'error') bb.log.error(message);
  else if (outcome.action === 'ignored') bb.log.debug(message);
  else bb.log.info(message);
}

function createLanes() {
  const tails = new Map<string, Promise<unknown>>();
  return async <T>(threadId: string, work: () => Promise<T>): Promise<T> => {
    const run = (tails.get(threadId) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => undefined);
    tails.set(threadId, tail);
    try {
      return await run;
    } finally {
      if (tails.get(threadId) === tail) tails.delete(threadId);
    }
  };
}

async function returnsEnabled(settings: Settings): Promise<boolean> {
  const values = await settings.get();
  return values.enabled && values.returnAfterCompact;
}

function registerSwitching(bb: BbPluginApi, settings: Settings): void {
  const inLane = createLanes();
  const switching = new Set<string>();
  bb.events.on('turn.failed', ({ threadId, ...event }: PluginTurnFailedEvent) =>
    inLane(threadId, async () => {
      switching.add(threadId);
      try {
        const config = await readConfig(settings, bb.storage.kv);
        logOutcome(bb, threadId, await handleTurnFailed(bb, { threadId, ...event }, config));
      } finally {
        switching.delete(threadId);
      }
    })
  );
  bb.events.on('thread.idle', ({ thread }) =>
    inLane(thread.id, async () => {
      if (!(await returnsEnabled(settings))) return;
      logOutcome(bb, thread.id, await returnAfterCompact(bb.sdk, thread.id, false));
    })
  );
  bb.experimental_hooks.on('message.dispatch', async (context) => {
    try {
      if (
        !switching.has(context.thread.id) &&
        (await returnsEnabled(settings)) &&
        (await shouldHold(bb.sdk, context))
      ) {
        return {
          action: 'wait',
          reason: 'Moving back to the preferred model after compacting',
          recheckAt: Date.now() + RECHECK_MS,
        };
      }
    } catch (error) {
      bb.log.error(`${context.thread.id}: could not check for a return: ${String(error)}`);
    }
    return { action: 'proceed' };
  });
  bb.events.on('message.queued', async ({ entry }) => {
    const { threadId, waitingOn } = entry;
    if (waitingOn?.kind !== 'plugin' || waitingOn.pluginId !== bb.pluginId) return;
    await inLane(threadId, async () => {
      logOutcome(bb, threadId, await returnAfterCompact(bb.sdk, threadId, true));
      await moveHeldMessage(bb.sdk, threadId, entry.id);
    });
    await bb.experimental_hooks.recheck('message.dispatch');
  });
}

export default function plugin(bb: BbPluginApi): void {
  const settings = defineSettings(bb);
  registerSwitching(bb, settings);
  bb.rpc.register(rpcContract, {
    async 'chains.get'() {
      return buildView(bb.sdk, await readStored(bb.storage.kv));
    },
    async 'chains.set'({ chains }) {
      return buildView(bb.sdk, await saveChains(bb, chains));
    },
  });
  bb.cli.register(
    defineCli({
      name: 'preservere',
      summary: 'Switch threads to the next model in a preference chain after content filter errors',
      commands: { ...chainCommands(bb), ...threadCommands(bb, settings) },
    })
  );
}
