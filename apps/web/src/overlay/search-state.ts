import { useEffect, useState } from 'react';
import { setDrawerOpen } from '../board/narrow-drawer.js';
import {
  consumeBootSearchShortcut,
  hasBlockingLayer,
  useKeyCommand,
  type ZToken,
} from '../keymap/keymap.js';

export const SEARCH_PANEL_Z: ZToken = '--z-modal';

export function useSearchState(initialOpen: boolean, initialQuery: string, keys = true) {
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState(initialQuery);
  useKeyCommand(
    'search.toggle',
    () => {
      if (open) {
        setOpen(false);
        return undefined;
      }
      if (hasBlockingLayer(SEARCH_PANEL_Z)) return false;
      setOpen(true);
      return undefined;
    },
    keys,
  );
  useKeyCommand(
    'search.open',
    () => {
      if (open) return undefined;
      if (hasBlockingLayer(SEARCH_PANEL_Z)) return false;
      setOpen(true);
      return undefined;
    },
    keys,
  );
  useEffect(() => {
    if (keys && consumeBootSearchShortcut()) {
      setOpen((value) => (value ? false : !hasBlockingLayer(SEARCH_PANEL_Z)));
    }
  }, [keys]);
  useEffect(() => {
    if (open) setDrawerOpen(false);
  }, [open]);
  return { open, setOpen, query, setQuery };
}
