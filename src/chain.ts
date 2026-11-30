export interface ChainEntry {
  raw: string;
  providerId: string | null;
  alias: string;
}

export type Chain = readonly ChainEntry[];

export interface ModelOption {
  providerId: string;
  model: string;
  displayName: string;
  reasoningLevels: readonly string[];
  defaultReasoningLevel: string | null;
}

export interface Current {
  providerId: string;
  model: string;
}

export interface Tried {
  models: ReadonlySet<string>;
  families: ReadonlySet<string>;
}

export type CatalogLookup = (providerId: string) => Promise<readonly ModelOption[]>;

export interface Target {
  entry: ChainEntry;
  option: ModelOption;
}

const PROVIDER_PREFIX = /^([a-z][a-z0-9-]*):(.+)$/;
const ENTRY_SEPARATOR = /\s*(?:->|→|=>|,|>)\s*/;
const CHAIN_SEPARATOR = /[\n;]+/;
const REGION_PREFIX = /^(?:global|us|eu|au|apac|jp|in|ca|uk|us-gov)\./;
const VENDOR_PREFIX =
  /^(?:anthropic|openai|xai|meta|mistral|amazon|google|deepseek|qwen|cohere|ai21|writer|moonshot|minimax|zai)\./;

export function modelKey(providerId: string, model: string): string {
  return `${providerId}:${model}`;
}

export function tokens(text: string): string[] {
  let normalized = text.toLowerCase();
  let previous = '';
  while (previous !== normalized) {
    previous = normalized;
    normalized = normalized.replace(/(\d)[-_](\d)/g, '$1.$2');
  }
  return normalized
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ')
    .split(/[^a-z0-9.]+/)
    .filter((token) => token.length > 0);
}

export function family(model: string): string {
  const id = model.toLowerCase();
  const base = id
    .slice(id.lastIndexOf('/') + 1)
    .replace(REGION_PREFIX, '')
    .replace(VENDOR_PREFIX, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/-\d{8}$/, '');
  return tokens(base).join(' ');
}

export function parseEntry(raw: string): ChainEntry | null {
  const text = raw.trim();
  if (text.length === 0) return null;
  const prefixed = PROVIDER_PREFIX.exec(text);
  const providerId = prefixed?.[1] ?? null;
  const alias = (prefixed?.[2] ?? text).trim();
  if (tokens(alias).length === 0) return null;
  return { raw: text, providerId, alias };
}

export function parseChains(text: string): Chain[] {
  return text
    .split(CHAIN_SEPARATOR)
    .map((line) =>
      line
        .split(ENTRY_SEPARATOR)
        .map(parseEntry)
        .filter((entry): entry is ChainEntry => entry !== null)
    )
    .filter((chain) => chain.length > 0);
}

function tokenMatches(wanted: string, actual: string): boolean {
  if (wanted === actual) return true;
  return actual.startsWith(`${wanted}.`) && /^\d{8}$/.test(actual.slice(wanted.length + 1));
}

function containsAll(wanted: readonly string[], actual: readonly string[]): boolean {
  return wanted.every((token) => actual.some((candidate) => tokenMatches(token, candidate)));
}

export function matchesAlias(alias: string, option: ModelOption): boolean {
  const wanted = tokens(alias);
  if (wanted.length === 0) return false;
  return (
    containsAll(wanted, tokens(option.model)) || containsAll(wanted, tokens(option.displayName))
  );
}

export function entryMatches(entry: ChainEntry, option: ModelOption): boolean {
  if (entry.providerId !== null && entry.providerId !== option.providerId) return false;
  return matchesAlias(entry.alias, option);
}

function commonPrefix(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  return index;
}

function isExact(alias: string, model: string): boolean {
  const wanted = alias.toLowerCase();
  const actual = model.toLowerCase();
  return actual === wanted || actual.endsWith(`/${wanted}`) || actual.endsWith(`.${wanted}`);
}

interface Ranked {
  option: ModelOption;
  exact: boolean;
  prefix: number;
  extra: number;
  index: number;
}

function compareRanked(left: Ranked, right: Ranked): number {
  if (left.exact !== right.exact) return left.exact ? -1 : 1;
  if (left.prefix !== right.prefix) return right.prefix - left.prefix;
  if (left.extra !== right.extra) return left.extra - right.extra;
  return left.index - right.index;
}

export function bestMatch(
  entry: ChainEntry,
  options: readonly ModelOption[],
  current: Current
): ModelOption | null {
  const wanted = tokens(entry.alias).length;
  const ranked = options
    .map((option, index) => ({ option, index }))
    .filter(({ option }) => entryMatches(entry, option))
    .map(
      ({ option, index }): Ranked => ({
        option,
        exact: isExact(entry.alias, option.model),
        prefix:
          option.providerId === current.providerId ? commonPrefix(option.model, current.model) : 0,
        extra: tokens(option.model).length - wanted,
        index,
      })
    )
    .sort(compareRanked);
  return ranked[0]?.option ?? null;
}

export function providerOrder(
  entry: ChainEntry,
  current: Current,
  providers: readonly string[]
): string[] {
  if (entry.providerId !== null) return [entry.providerId];
  return [current.providerId, ...providers.filter((id) => id !== current.providerId)];
}

function sameFamily(
  entry: ChainEntry,
  options: readonly ModelOption[],
  current: Current
): ModelOption | null {
  const wanted = family(entry.alias);
  const ranked = options
    .map((option, index) => ({ option, index }))
    .filter(({ option }) => family(option.model) === wanted)
    .map(
      ({ option, index }): Ranked => ({
        option,
        exact: false,
        prefix: commonPrefix(option.model, current.model),
        extra: 0,
        index,
      })
    )
    .sort(compareRanked);
  return ranked[0]?.option ?? null;
}

export async function resolveEntry(
  entry: ChainEntry,
  current: Current,
  providers: readonly string[],
  catalog: CatalogLookup
): Promise<ModelOption | null> {
  if (entry.providerId !== null) {
    const own = sameFamily(entry, await catalog(current.providerId), current);
    if (own !== null) return own;
  }
  for (const providerId of providerOrder(entry, current, providers)) {
    const match = bestMatch(entry, await catalog(providerId), current);
    if (match !== null) return match;
  }
  return null;
}

export function currentOption(current: Current, options: readonly ModelOption[]): ModelOption {
  return (
    options.find((option) => option.model === current.model) ?? {
      providerId: current.providerId,
      model: current.model,
      displayName: current.model,
      reasoningLevels: [],
      defaultReasoningLevel: null,
    }
  );
}

export function selectChain(chains: readonly Chain[], current: ModelOption): Chain | null {
  return (
    chains.find((chain) =>
      chain.some(
        (entry) => entryMatches(entry, current) || family(entry.alias) === family(current.model)
      )
    ) ??
    chains[0] ??
    null
  );
}

export function triedAfterFailure(current: ModelOption, tried: Tried): Tried {
  const models = new Set(tried.models);
  models.add(modelKey(current.providerId, current.model));
  const families = new Set(tried.families);
  families.add(family(current.model));
  return { models, families };
}

export async function nextTarget(
  chain: Chain,
  current: Current,
  tried: Tried,
  providers: readonly string[],
  catalog: CatalogLookup
): Promise<Target | null> {
  for (const entry of chain) {
    const option = await resolveEntry(entry, current, providers, catalog);
    if (option === null) continue;
    if (tried.models.has(modelKey(option.providerId, option.model))) continue;
    if (tried.families.has(family(option.model))) continue;
    return { entry, option };
  }
  return null;
}

export function reasoningFor(option: ModelOption, requested: string | null): string | null {
  if (requested !== null && option.reasoningLevels.includes(requested)) return requested;
  return option.defaultReasoningLevel ?? requested;
}
