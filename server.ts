import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { cliCommand, defineCli, PluginCliError } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { type Chain, type Current, parseChains, resolveEntry } from './src/chain.ts';
import { compilePattern, DEFAULT_FILTER_PATTERN, isValidPattern } from './src/detect.ts';
import { emptyState, parseState, toMetadata } from './src/state.ts';
import {
  availableProviders,
  type Config,
  catalogLookup,
  handleTurnFailed,
  type Outcome,
  readExecution,
} from './src/switcher.ts';

export const DEFAULT_CHAINS = 'opus-5.5 -> astra-6.2 -> grok-4.7';
export const HOLD_MS = 10 * 60 * 1000;

function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    enabled: { type: 'boolean', label: 'Switch models on content filter errors', default: true },
    chains: {
      type: 'string',
      label: 'Preference chains',
      description:
        'One chain per line, best model first, entries separated by ->. An entry is a model name such as opus-5.5, or provider:model such as claude-code:claude-opus-5-5.',
      experimental_multiline: true,
      experimental_schema: z
        .string()
        .refine((value) => parseChains(value).length > 0, 'Add at least one chain'),
      default: DEFAULT_CHAINS,
    },
    handoff: {
      type: 'boolean',
      label: 'Hand off to a new thread when the next model needs another provider',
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

export async function readConfig(settings: Settings): Promise<Config> {
  const values = await settings.get();
  return {
    enabled: values.enabled,
    chains: parseChains(values.chains),
    detect: {
      pattern: compilePattern(values.filterPattern),
      policyCategory: values.policyCategory,
    },
    handoff: values.handoff,
    holdMs: HOLD_MS,
  };
}

export function describeOutcome(threadId: string, outcome: Outcome): string {
  switch (outcome.action) {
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

function registerCli(bb: BbPluginApi, settings: Settings): void {
  const thread = { name: 'thread', description: 'Thread id; defaults to the calling thread' };
  bb.cli.register(
    defineCli({
      name: 'preservere',
      summary: 'Switch threads to the next model in a preference chain after content filter errors',
      commands: {
        status: cliCommand({
          summary: "Show a thread's tried models and switches",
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
            const config = await readConfig(settings);
            const stdout = await resolveChains(
              bb,
              config,
              input.positionals.thread ?? ctx.threadId
            );
            return { exitCode: 0, stdout };
          },
        }),
      },
    })
  );
}

export default function plugin(bb: BbPluginApi): void {
  const settings = defineSettings(bb);
  bb.events.on('turn.failed', async (event: PluginTurnFailedEvent) => {
    const outcome = await handleTurnFailed(bb, event, await readConfig(settings));
    const message = describeOutcome(event.threadId, outcome);
    if (outcome.action === 'error') bb.log.error(message);
    else if (outcome.action === 'ignored') bb.log.debug(message);
    else bb.log.info(message);
  });
  registerCli(bb, settings);
}
