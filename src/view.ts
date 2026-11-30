import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {
  bestMatch,
  type CatalogLookup,
  type ChainEntry,
  type ModelOption,
  resolveEntry,
} from './chain.ts';
import { MAX_CHAINS, MAX_ENTRIES, type StoredChains, toChains } from './store.ts';
import { catalogLookup } from './switcher.ts';

const entrySchema = z.object({
  raw: z.string(),
  providerId: z.string().nullable(),
  model: z.string(),
  displayName: z.string(),
  providerName: z.string().nullable(),
  resolved: z.string().nullable(),
  available: z.boolean(),
});

const viewSchema = z.object({
  chains: z.array(z.array(entrySchema)),
  suggestion: z
    .object({ providerId: z.string(), model: z.string(), reasoningLevel: z.string() })
    .nullable(),
});

export type EntryView = z.infer<typeof entrySchema>;
export type ChainsView = z.infer<typeof viewSchema>;

export const rpcContract = defineRpcContract({
  'chains.get': { input: z.null(), output: viewSchema },
  'chains.set': {
    input: z
      .object({
        chains: z.array(z.array(z.string().min(1).max(500)).max(MAX_ENTRIES)).max(MAX_CHAINS),
      })
      .strict(),
    output: viewSchema,
  },
});

type Sdk = BbPluginApi['sdk'];

interface Directory {
  available: readonly string[];
  names: ReadonlyMap<string, string>;
  catalog: CatalogLookup;
}

async function directory(sdk: Sdk): Promise<Directory> {
  const providers = await sdk.providers.list();
  const available = providers
    .filter((provider) => provider.available)
    .map((provider) => provider.id);
  const names = new Map(providers.map((provider) => [provider.id, provider.displayName]));
  return { available, names, catalog: catalogLookup(sdk, null, (id) => available.includes(id)) };
}

function providerName(dir: Directory, providerId: string): string {
  return dir.names.get(providerId) ?? providerId;
}

async function pinnedView(
  entry: ChainEntry,
  providerId: string,
  dir: Directory
): Promise<EntryView> {
  const options = await dir.catalog(providerId);
  const match =
    options.find((option) => option.model === entry.alias) ??
    bestMatch(entry, options, { providerId, model: entry.alias });
  return {
    raw: entry.raw,
    providerId,
    model: match?.model ?? entry.alias,
    displayName: match?.displayName ?? entry.alias,
    providerName: providerName(dir, providerId),
    resolved: null,
    available: match !== null,
  };
}

async function aliasView(entry: ChainEntry, dir: Directory): Promise<EntryView> {
  const current = { providerId: dir.available[0] ?? '', model: '' };
  const option = await resolveEntry(entry, current, dir.available, dir.catalog);
  return {
    raw: entry.raw,
    providerId: null,
    model: entry.alias,
    displayName: entry.alias,
    providerName: null,
    resolved:
      option === null ? null : `${providerName(dir, option.providerId)} · ${option.displayName}`,
    available: option !== null,
  };
}

function entryView(entry: ChainEntry, dir: Directory): Promise<EntryView> {
  return entry.providerId === null
    ? aliasView(entry, dir)
    : pinnedView(entry, entry.providerId, dir);
}

function suggestionFrom(option: ModelOption) {
  return {
    providerId: option.providerId,
    model: option.model,
    reasoningLevel: option.defaultReasoningLevel ?? 'medium',
  };
}

async function suggestion(
  chains: EntryView[][],
  dir: Directory
): Promise<ChainsView['suggestion']> {
  const last = chains
    .flat()
    .reverse()
    .find((entry) => entry.providerId !== null && entry.available);
  if (last?.providerId) {
    const option = (await dir.catalog(last.providerId)).find((item) => item.model === last.model);
    if (option) return suggestionFrom(option);
  }
  for (const providerId of dir.available) {
    const [first] = await dir.catalog(providerId);
    if (first) return suggestionFrom(first);
  }
  return null;
}

export async function buildView(sdk: Sdk, stored: StoredChains): Promise<ChainsView> {
  const dir = await directory(sdk);
  const chains: EntryView[][] = [];
  for (const chain of toChains(stored)) {
    chains.push(await Promise.all(chain.map((entry) => entryView(entry, dir))));
  }
  return { chains, suggestion: await suggestion(chains, dir) };
}
