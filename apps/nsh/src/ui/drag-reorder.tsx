import { type ContextMenuEvent, type JSX, signal, View } from "nsh";

export type DropEdge = "before" | "after";

export interface ReorderDragValue {
  kind: "reorder";
  group: string;
  id: string;
}

export function reorderDragOf(value: unknown, group: string): ReorderDragValue | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<ReorderDragValue>;
  if (v.kind !== "reorder" || v.group !== group || typeof v.id !== "string") return null;
  return v as ReorderDragValue;
}

export function reorderIds(
  ids: readonly string[],
  draggedId: string,
  targetId: string,
  edge: DropEdge,
): string[] {
  if (draggedId === targetId) return [...ids];
  const from = ids.indexOf(draggedId);
  const to = ids.indexOf(targetId);
  if (from === -1 || to === -1) return [...ids];
  const next = ids.filter((id) => id !== draggedId);
  const anchor = next.indexOf(targetId);
  const insertAt = edge === "before" ? anchor : anchor + 1;
  next.splice(insertAt, 0, draggedId);
  return next;
}

export function ReorderableRow(props: {
  group: string;
  id: string;
  disabled?: boolean;
  testID?: string;
  class?: string;
  indicatorInset?: number;
  preview: JSX.Element;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onContextMenu?: (e: ContextMenuEvent) => void;
  onReorder: (draggedId: string, targetId: string, edge: DropEdge) => void;
  children?: JSX.Element;
}) {
  const dropEdge = signal<DropEdge | null>(null);
  const inset = () => props.indicatorInset ?? 8;
  return (
    <View
      testID={props.testID}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      onContextMenu={props.onContextMenu}
      dragValue={props.disabled ? undefined : ({ kind: "reorder", group: props.group, id: props.id } satisfies ReorderDragValue)}
      dragPreview={props.preview}
      canDrop={(value) => {
        if (props.disabled) return false;
        const drag = reorderDragOf(value, props.group);
        return drag !== null && drag.id !== props.id;
      }}
      onDragOver={(e) => {
        if (props.disabled) return;
        dropEdge.set(e.y < e.height / 2 ? "before" : "after");
      }}
      onDragLeave={() => dropEdge.set(null)}
      onDrop={(e) => {
        if (props.disabled) return;
        const drag = reorderDragOf(e.value, props.group);
        const edge: DropEdge = e.y < e.height / 2 ? "before" : "after";
        dropEdge.set(null);
        if (!drag || drag.id === props.id) return;
        props.onReorder(drag.id, props.id, edge);
      }}
      class={`relative data-dragging:opacity-40 ${props.class ?? ""}`}
    >
      <If when={dropEdge()}>
        {(edge) => (
          <View
            class="h-[2px] rounded-full bg-resize"
            style={{
              position: "absolute",
              left: inset(),
              right: inset(),
              ...(edge() === "before" ? { top: -1 } : { bottom: -1 }),
            }}
          />
        )}
      </If>
      {props.children}
    </View>
  );
}
