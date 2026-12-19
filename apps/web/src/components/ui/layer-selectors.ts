export const DIALOG_LAYER_SEL = '[data-slot="dialog-content"],[data-slot="alert-dialog-content"]';

export const FLOATING_LAYER_SEL =
  '[data-slot="popover-content"],[data-slot="select-content"],[data-slot="dropdown-menu-content"],[data-slot="context-menu-content"],[data-slot="combobox-content"]';

const OPEN_LAYER_PARTS = [
  DIALOG_LAYER_SEL,
  FLOATING_LAYER_SEL,
  '[role="dialog"],[role="alertdialog"],[role="menu"]',
]
  .join(',')
  .split(',');

export const OPEN_LAYER_SEL = OPEN_LAYER_PARTS.map(
  (part) => `${part}:not([data-closed]):not([hidden])`,
).join(',');
