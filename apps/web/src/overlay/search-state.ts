import { useEffect, useState } from 'react';
import { consumeBootSearchShortcut, hasBlockingLayer, useKeyCommand } from '../keymap/keymap.js';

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
      if (hasBlockingLayer()) return false;
      setOpen(true);
      return undefined;
    },
    keys,
  );
  useKeyCommand(
    'search.open',
    () => {
      if (open) return undefined;
      if (hasBlockingLayer()) return false;
      setOpen(true);
      return undefined;
    },
    keys,
  );
  useEffect(() => {
    if (keys && consumeBootSearchShortcut()) {
      setOpen((value) => !value);
    }
  }, [keys]);
  return { open, setOpen, query, setQuery };
}
