// The window (L0) row that holds content sheets: from 641px it insets them `--sheet-inset` from the window's top, right
// and bottom and leaves the first one flush with the sidebar edge (`.sheet-row` in styles/app.css).
export const SHEET_ROW = 'sheet-row relative isolate flex min-h-0 min-w-0 flex-1';

// A content sheet (L1): `--background`, and from 641px Rex's pane face, `--radius-sheet` with `--sheet-edge`
// (`.sheet` in styles/app.css). A phone sheet is the whole screen and draws no edge.
export const SHEET = 'sheet relative flex min-h-0 min-w-0 flex-1 overflow-hidden';

export const HOME_COMPOSER_CLS =
  'mx-auto mb-[max(var(--composer-bottom-gap),env(safe-area-inset-bottom))] w-[calc(100%-2rem)] max-w-chat flex-none';
