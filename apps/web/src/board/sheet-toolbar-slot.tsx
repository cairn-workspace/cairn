import { registerSheetToolbarSlot } from './sidebar-state.js';

// Where a sheet's title row takes the folded sidebar's toolbar: at its start, on the corner line, the three 28px plates
// on Rex's 30px pitch. Empty (sidebar unfolded, or this sheet hidden) it takes no space.
export function SheetToolbarSlot({ active = true }: { active?: boolean }) {
  return (
    <div
      ref={active ? registerSheetToolbarSlot : undefined}
      data-slot="sheet-toolbar"
      className="mr-1 flex flex-none items-center gap-0.5 empty:hidden"
    />
  );
}

// The title row of a sheet with no title of its own (the projects' loading, failed and not-found sheets): Rex's 34px
// pane header, holding only the slot, so the folded sidebar's toolbar is never stranded.
export function SheetTitleRow() {
  return (
    <div className="flex h-8.5 flex-none items-center pl-3">
      <SheetToolbarSlot />
    </div>
  );
}
