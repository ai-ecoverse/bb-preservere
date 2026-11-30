import { z } from 'zod';
import { type Chain, type ChainEntry, parseChains, parseEntry } from './chain.ts';

export const CHAINS_KEY = 'chains';
export const DEFAULT_CHAINS = 'opus-5.5 -> astra-6.2 -> grok-4.7';
export const MAX_CHAINS = 20;
export const MAX_ENTRIES = 30;

export type StoredChains = string[][];

export interface ChainStore {
  get<T>(key: string): Promise<T | null | undefined> | T | null | undefined;
  set(key: string, value: StoredChains): Promise<unknown> | unknown;
}

const storedSchema = z.array(z.array(z.string()));

export function fromText(text: string): StoredChains {
  return parseChains(text).map((chain) => chain.map((entry) => entry.raw));
}

export function toText(stored: StoredChains): string {
  return stored.map((chain) => chain.join(' -> ')).join('\n');
}

export function normalize(stored: StoredChains): StoredChains {
  return stored
    .map((chain) =>
      chain
        .map((raw) => parseEntry(raw)?.raw ?? null)
        .filter((raw): raw is string => raw !== null)
        .filter((raw, index, all) => all.indexOf(raw) === index)
        .slice(0, MAX_ENTRIES)
    )
    .filter((chain) => chain.length > 0)
    .slice(0, MAX_CHAINS);
}

export function toChains(stored: StoredChains): Chain[] {
  return stored.map((chain) =>
    chain.map((raw) => parseEntry(raw)).filter((entry): entry is ChainEntry => entry !== null)
  );
}

export async function readStored(store: ChainStore): Promise<StoredChains> {
  const parsed = storedSchema.safeParse(await store.get(CHAINS_KEY));
  return parsed.success ? normalize(parsed.data) : fromText(DEFAULT_CHAINS);
}

export async function writeStored(store: ChainStore, stored: StoredChains): Promise<StoredChains> {
  const next = normalize(stored);
  await store.set(CHAINS_KEY, next);
  return next;
}
