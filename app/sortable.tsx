import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { restrictToParentElement, restrictToVerticalAxis } from '@dnd-kit/modifiers';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import type { ReactNode } from 'react';
import { Button, cn } from './ui.tsx';

export function SortableList({
  ids,
  onReorder,
  children,
}: {
  ids: readonly string[];
  onReorder: (from: number, to: number) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const onDragEnd = (event: DragEndEvent) => {
    const from = ids.indexOf(String(event.active.id));
    const to = event.over ? ids.indexOf(String(event.over.id)) : -1;
    if (from !== -1 && to !== -1 && from !== to) onReorder(from, to);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={[...ids]} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

export function useSortableRow(id: string, label: string, disabled: boolean) {
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });
  const handle = (
    <Button
      ref={setActivatorNodeRef}
      variant="ghost"
      size="icon"
      className={cn(
        '-ml-2 h-8 w-7 shrink-0 touch-none text-muted-foreground',
        !disabled && 'cursor-grab active:cursor-grabbing'
      )}
      disabled={disabled}
      aria-label={`Reorder ${label}`}
      {...attributes}
      {...listeners}
    >
      <Icon name="DragDropVertical" className="size-4" aria-hidden />
    </Button>
  );
  return {
    setNodeRef,
    style: { transform: CSS.Translate.toString(transform), transition },
    className: isDragging ? 'relative z-10 rounded-md bg-card opacity-90 shadow-lift' : undefined,
    handle,
  };
}

export function move<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}
