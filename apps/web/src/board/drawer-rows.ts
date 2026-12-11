// The drawer's shared row vocabulary (plan S7, Rex's sidebar and tab bar). Hover and press for every one of these come
// from the shared row rules in styles/app.css (data-slot="drawer-row" or role="tab"), never from per-component classes.

// A section tab in the drawer header, ink-2 at rest; the selected one wears the selection material (--select-fill,
// --select-edge). It centres on the corner line, kept --tab-inset from the sheet's top and left edge and concentric with
// its corner (--tab-h, --radius-tab; OWN-3). The after: inset keeps a 34px hit area, and 46px on touch (A8).
export const DRAWER_TAB =
  'relative inline-flex h-(--tab-h) flex-none cursor-pointer items-center rounded-(--radius-tab) border-0 px-2 text-ui font-normal after:absolute after:inset-x-0 after:-inset-y-2 pointer-coarse:after:-inset-y-3.5';

// A list row (Details folds, Advanced, the runner switcher): Rex's 32px capsule with its label at x 20 from the sheet
// edge (the list's 8px inset plus the row's 12px padding).
export const DRAWER_ROW =
  'flex h-(--row-h) w-full cursor-pointer items-center justify-between gap-2 rounded-(--radius-button) border-0 bg-transparent px-3 text-left text-ui text-foreground no-underline pointer-coarse:h-11';

// A stack of rows: 32px rows on Rex's 34px pitch, so the gap is whatever --row-pitch leaves over --row-h.
export const ROW_STACK = 'flex flex-col gap-[calc(var(--row-pitch)-var(--row-h))]';

// The current row: the selection capsule (D4).
export const DRAWER_ROW_CURRENT = 'bg-(--select-fill) shadow-(--select-edge)';

// A section label (Rex's sidebar section label): caption size in ink-2 (D5), on the row's label column, its count
// beside it. No box and no rule around a section (D3).
export const DRAWER_SECTION_LABEL =
  'm-0 flex h-8 items-center gap-2 px-3 text-caption font-medium text-content-secondary';
