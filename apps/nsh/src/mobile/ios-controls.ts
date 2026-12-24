export type ImperativeMenuInput =
  | null
  | undefined
  | false
  | { type: 'separator' }
  | {
      type?: 'item';
      label: string;
      subtitle?: string;
      sfSymbol?: string;
      checked?: boolean;
      disabled?: boolean;
      destructive?: boolean;
      onSelect?: () => void;
      submenu?: readonly ImperativeMenuInput[];
    };

export type DeclarativeIosMenuItem =
  | { kind: 'separator' }
  | {
      kind: 'action';
      label: string;
      subtitle?: string;
      sfSymbol?: string;
      checked: boolean;
      disabled: boolean;
      destructive: boolean;
      onSelect?: () => void;
    }
  | {
      kind: 'submenu';
      label: string;
      sfSymbol?: string;
      items: DeclarativeIosMenuItem[];
    };

export interface IosSelectOption<T extends string = string> {
  value: T;
  label: string;
  subtitle?: string;
  sfSymbol?: string;
  disabled?: boolean;
}

export interface IosHeaderBarItemInput {
  id: string;
  title: string;
  sfSymbol?: string;
  menuItems?: readonly ImperativeMenuInput[];
  onPress?: () => void;
  role?: 'default' | 'primary' | 'destructive';
}

export interface IosHeaderBarItem {
  id: string;
  title: string;
  sfSymbol?: string;
  menu?: DeclarativeIosMenuItem[];
  onPress?: () => void;
  role: 'default' | 'primary' | 'destructive';
}

export type IosSheetKind = 'form' | 'picker' | 'detail' | 'confirm';

export interface IosSheetPresentation {
  presentation: 'pageSheet';
  detents: readonly ('medium' | 'large')[];
  grabberVisible: boolean;
  useSystemAnimation: true;
}

export interface IosControlBackendMap {
  menu: string;
  contextMenu: string;
  select: string;
  switch: string;
  spinner: string;
  searchField: string;
  sheet: string;
  barButton: string;
  useSystemMotion: boolean;
}

/**
 * Converts Cairn's imperative `openNativeMenu` items into declarative `UIMenu`
 * items for `nsh/base` `MenuButton` and `ContextMenu` on iOS, collapsing
 * redundant separators and preserving nested submenus.
 */
export function toDeclarativeIosMenuItems(
  raw: readonly ImperativeMenuInput[],
): DeclarativeIosMenuItem[] {
  const out: DeclarativeIosMenuItem[] = [];

  for (const entry of raw) {
    if (!entry) continue;
    if (entry.type === 'separator') {
      if (out.length === 0 || out[out.length - 1]?.kind === 'separator') continue;
      out.push({ kind: 'separator' });
      continue;
    }
    if (entry.submenu !== undefined) {
      const children = toDeclarativeIosMenuItems(entry.submenu);
      if (children.length === 0) continue;
      out.push({
        kind: 'submenu',
        label: entry.label,
        ...(entry.sfSymbol !== undefined ? { sfSymbol: entry.sfSymbol } : {}),
        items: children,
      });
      continue;
    }
    out.push({
      kind: 'action',
      label: entry.label,
      ...(entry.subtitle !== undefined ? { subtitle: entry.subtitle } : {}),
      ...(entry.sfSymbol !== undefined ? { sfSymbol: entry.sfSymbol } : {}),
      checked: entry.checked === true,
      disabled: entry.disabled === true,
      destructive: entry.destructive === true,
      ...(entry.onSelect !== undefined ? { onSelect: entry.onSelect } : {}),
    });
  }

  while (out.length > 0 && out[out.length - 1]?.kind === 'separator') {
    out.pop();
  }
  return out;
}

/**
 * Builds declarative `UIMenu` items for select controls (voice "install to",
 * task account primary/backup picker, model picker) so selects open from the
 * trigger button as a system bubble rather than a bottom sheet.
 */
export function buildIosSelectMenuItems<T extends string>(input: {
  options: readonly IosSelectOption<T>[];
  selectedValue: T | null | undefined;
  onSelect: (value: T) => void;
}): DeclarativeIosMenuItem[] {
  return input.options.map((opt) => ({
    kind: 'action',
    label: opt.label,
    ...(opt.subtitle !== undefined ? { subtitle: opt.subtitle } : {}),
    ...(opt.sfSymbol !== undefined ? { sfSymbol: opt.sfSymbol } : {}),
    checked: opt.value === input.selectedValue,
    disabled: opt.disabled === true,
    destructive: false,
    onSelect: () => input.onSelect(opt.value),
  }));
}

export function buildIosHeaderBarItem(input: IosHeaderBarItemInput): IosHeaderBarItem {
  const menu =
    input.menuItems !== undefined ? toDeclarativeIosMenuItems(input.menuItems) : undefined;
  return {
    id: input.id,
    title: input.title,
    ...(input.sfSymbol !== undefined ? { sfSymbol: input.sfSymbol } : {}),
    ...(menu !== undefined && menu.length > 0 ? { menu } : {}),
    ...(input.onPress !== undefined ? { onPress: input.onPress } : {}),
    role: input.role ?? 'default',
  };
}

export function resolveIosSheetPresentation(kind: IosSheetKind): IosSheetPresentation {
  switch (kind) {
    case 'confirm':
      return {
        presentation: 'pageSheet',
        detents: ['medium'],
        grabberVisible: true,
        useSystemAnimation: true,
      };
    case 'picker':
    case 'detail':
      return {
        presentation: 'pageSheet',
        detents: ['medium', 'large'],
        grabberVisible: true,
        useSystemAnimation: true,
      };
    case 'form':
      return {
        presentation: 'pageSheet',
        detents: ['large'],
        grabberVisible: true,
        useSystemAnimation: true,
      };
  }
}

export function resolveIosControlBackend(os: string): IosControlBackendMap {
  if (os === 'ios') {
    return {
      menu: 'UIMenu',
      contextMenu: 'UIContextMenuInteraction',
      select: 'UIMenu',
      switch: 'UISwitch',
      spinner: 'UIActivityIndicatorView',
      searchField: 'UISearchBar',
      sheet: 'UISheetPresentationController',
      barButton: 'UIBarButtonItem',
      useSystemMotion: true,
    };
  }
  return {
    menu: 'NSMenu',
    contextMenu: 'NSMenu',
    select: 'NSPopUpButton',
    switch: 'NSSwitch',
    spinner: 'NSProgressIndicator',
    searchField: 'NSSearchField',
    sheet: 'NSWindowSheet',
    barButton: 'NSButton',
    useSystemMotion: os === 'macos',
  };
}
