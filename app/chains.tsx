import {
  type ExperimentalProviderModelPickerValue,
  experimental_Icon as Icon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useProviders as useProviders,
  useRealtime,
  useRpc,
} from '@get-bb/plugin-sdk/app';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChainsView, EntryView, rpcContract } from '../src/view.ts';
import { move, SortableList, useSortableRow } from './sortable.tsx';
import { Badge, Button, Card, cn, PlusIcon, ROW, SettingsHeader } from './ui.tsx';

type PickerValue = ExperimentalProviderModelPickerValue;
type Suggestion = NonNullable<ChainsView['suggestion']>;

const DESCRIPTION =
  'When a content filter stops a turn, the thread moves to the next model in its chain that it has not tried yet. A thread uses the first chain that lists its model. Drag to change the order.';

function useChains() {
  const rpc = useRpc<typeof rpcContract>();
  const [view, setView] = useState<ChainsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);
  const load = useCallback(() => {
    rpc.call('chains.get', null).then((next) => {
      setView(next);
      setError(null);
    }, fail);
  }, [rpc, fail]);
  useEffect(load, [load]);
  useRealtime('chains-changed', load);
  const save = useCallback(
    (chains: EntryView[][]) => {
      setView((current) => (current === null ? current : { ...current, chains }));
      const raws = chains.map((chain) => chain.map((entry) => entry.raw));
      rpc.call('chains.set', { chains: raws }).then((next) => {
        setView(next);
        setError(null);
      }, fail);
    },
    [rpc, fail]
  );
  return { view, error, save };
}

function pickerValue(suggestion: Suggestion): PickerValue {
  return {
    providerId: suggestion.providerId,
    model: suggestion.model,
    reasoningLevel: suggestion.reasoningLevel as PickerValue['reasoningLevel'],
  };
}

function pickedEntry(value: PickerValue): EntryView {
  return {
    raw: `${value.providerId}:${value.model}`,
    providerId: value.providerId,
    model: value.model,
    displayName: value.model,
    providerName: null,
    resolved: null,
    available: true,
  };
}

function subtitle(entry: EntryView): string {
  if (entry.providerId !== null) return entry.providerName ?? entry.providerId;
  return entry.resolved === null ? 'Any provider' : `Any provider · ${entry.resolved}`;
}

function EntryIcon({ entry }: { entry: EntryView }) {
  const { providers } = useProviders();
  if (entry.providerId === null) {
    return <Icon name="Globe" className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
  }
  const provider = providers.find((item) => item.id === entry.providerId) ?? {
    id: entry.providerId,
  };
  return (
    <ProviderIcon
      providerKind="agent"
      provider={provider}
      fallback="Bot"
      className="size-4 shrink-0"
    />
  );
}

function EntryRow({
  entry,
  first,
  onRemove,
}: {
  entry: EntryView;
  first: boolean;
  onRemove: () => void;
}) {
  const row = useSortableRow(entry.raw, entry.displayName, false);
  return (
    <div ref={row.setNodeRef} style={row.style} className={cn(ROW, row.className)}>
      {row.handle}
      <EntryIcon entry={entry} />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-foreground">{entry.displayName}</p>
        <p className="truncate text-xs text-subtle-foreground">{subtitle(entry)}</p>
      </div>
      {entry.available ? null : <Badge>Unavailable</Badge>}
      {first && entry.available ? <Badge>First choice</Badge> : null}
      <Button
        variant="ghost"
        size="icon"
        className="size-8 shrink-0 text-muted-foreground"
        aria-label={`Remove ${entry.displayName}`}
        onClick={onRemove}
      >
        <Icon name="X" className="size-4" aria-hidden />
      </Button>
    </div>
  );
}

function AddModel({
  suggestion,
  open,
  onOpenChange,
  onAdd,
  existing,
}: {
  suggestion: Suggestion | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (value: PickerValue) => void;
  existing: readonly string[];
}) {
  const [draft, setDraft] = useState<PickerValue | null>(null);
  const picker = useRef<HTMLDivElement>(null);
  const value = draft ?? (suggestion === null ? null : pickerValue(suggestion));
  useEffect(() => {
    if (open) picker.current?.querySelector<HTMLButtonElement>('button')?.click();
  }, [open]);
  if (!open) {
    return (
      <div className={ROW}>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 text-muted-foreground"
          onClick={() => onOpenChange(true)}
        >
          <PlusIcon />
          Add model
        </Button>
      </div>
    );
  }
  if (value === null) {
    return <p className={cn(ROW, 'text-muted-foreground')}>No provider lists any models yet.</p>;
  }
  const duplicate = existing.includes(`${value.providerId}:${value.model}`);
  const close = () => {
    setDraft(null);
    onOpenChange(false);
  };
  return (
    <div className={cn(ROW, 'flex-wrap')}>
      <div ref={picker} className="min-w-0">
        <ProviderModelPicker value={value} onChange={setDraft} />
      </div>
      <div className="ml-auto flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={close}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={duplicate}
          title={duplicate ? 'Already in this chain' : undefined}
          onClick={() => {
            onAdd(value);
            close();
          }}
        >
          Add
        </Button>
      </div>
    </div>
  );
}

function ChainCard({
  entries,
  label,
  suggestion,
  adding,
  onAddingChange,
  onChange,
}: {
  entries: EntryView[];
  label: string | null;
  suggestion: Suggestion | null;
  adding: boolean;
  onAddingChange: (open: boolean) => void;
  onChange: (entries: EntryView[]) => void;
}) {
  const ids = entries.map((entry) => entry.raw);
  return (
    <div className="space-y-2">
      {label === null ? null : (
        <p className="text-xs font-medium text-subtle-foreground">{label}</p>
      )}
      <Card>
        <SortableList ids={ids} onReorder={(from, to) => onChange(move(entries, from, to))}>
          {entries.map((entry, index) => (
            <EntryRow
              key={entry.raw}
              entry={entry}
              first={index === 0}
              onRemove={() => onChange(entries.filter((_, other) => other !== index))}
            />
          ))}
        </SortableList>
        <AddModel
          suggestion={suggestion}
          open={adding}
          onOpenChange={onAddingChange}
          existing={ids}
          onAdd={(value) => onChange([...entries, pickedEntry(value)])}
        />
      </Card>
    </div>
  );
}

export function ChainsSection() {
  const { view, error, save } = useChains();
  const [draftChain, setDraftChain] = useState(false);
  const [adding, setAdding] = useState<number | null>(null);
  if (view === null) {
    return <p className="text-sm text-muted-foreground">{error ?? 'Loading preference chains…'}</p>;
  }
  const chains = draftChain ? [...view.chains, []] : view.chains;
  const update = (index: number, entries: EntryView[]) => {
    if (index === view.chains.length) setDraftChain(false);
    const next = chains.map((chain, other) => (other === index ? entries : chain));
    save(next.filter((chain) => chain.length > 0));
  };
  const addChain = () => {
    setDraftChain(true);
    setAdding(view.chains.length);
  };
  return (
    <section data-settings-anchor="Preference chains" className="@container/settings space-y-3">
      <SettingsHeader
        title="Preference chains"
        description={DESCRIPTION}
        action={
          <Button variant="outline" size="sm" onClick={addChain} disabled={draftChain}>
            <PlusIcon />
            Add a chain
          </Button>
        }
      />
      {error === null ? null : <p className="text-xs text-destructive">{error}</p>}
      {chains.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No chains yet. Add one to start switching models.
        </p>
      ) : null}
      {chains.map((entries, index) => (
        <ChainCard
          key={index === view.chains.length ? 'draft' : `chain-${index}`}
          entries={entries}
          label={chains.length > 1 ? `Chain ${index + 1}` : null}
          suggestion={view.suggestion}
          adding={adding === index || entries.length === 0}
          onAddingChange={(open) => {
            setAdding(open ? index : null);
            if (!open && entries.length === 0) setDraftChain(false);
          }}
          onChange={(next) => update(index, next)}
        />
      ))}
    </section>
  );
}
