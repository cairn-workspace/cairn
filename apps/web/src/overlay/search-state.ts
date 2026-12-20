import { useEffect, useState } from 'react';
import { setDrawerOpen } from '../board/narrow-drawer.js';
import {
  consumeBootSearchShortcut,
  hasBlockingLayer,
  useKeyCommand,
  type ZToken,
} from '../keymap/keymap.js';
import { useBackgroundInert } from './background-inert.js';

export const SEARCH_PANEL_Z: ZToken = '--z-modal';

export function useSearchState(initialOpen: boolean, initialQuery: string, keys = true) {
  const blocked = useBackgroundInert();
  const keysEnabled = keys && !blocked;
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
    keysEnabled,
  );
  useKeyCommand(
    'search.open',
    () => {
      if (open) return undefined;
      if (hasBlockingLayer(SEARCH_PANEL_Z)) return false;
      setOpen(true);
      return undefined;
    },
    keysEnabled,
  );
  useEffect(() => {
    if (blocked) setOpen(false);
  }, [blocked]);
  useEffect(() => {
    if (keysEnabled && consumeBootSearchShortcut()) {
      setOpen((value) => (value ? false : !hasBlockingLayer(SEARCH_PANEL_Z)));
    }
  }, [keysEnabled]);
  const visible = blocked ? false : open;
  useEffect(() => {
    if (visible) setDrawerOpen(false);
  }, [visible]);
  return { open: visible, setOpen, query, setQuery };
}
