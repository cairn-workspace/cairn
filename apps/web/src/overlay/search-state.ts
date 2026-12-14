import { useEffect, useState } from 'react';
import { consumeBootSearchShortcut, useKeyCommand } from '../keymap/keymap.js';

export function useSearchState(initialOpen: boolean, initialQuery: string, keys = true) {
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState(initialQuery);
  useKeyCommand('search.toggle', () => setOpen((value) => !value), keys);
  useKeyCommand('search.open', () => setOpen(true), keys);
  useEffect(() => {
    if (keys && consumeBootSearchShortcut()) {
      setOpen((value) => !value);
    }
  }, [keys]);
  return { open, setOpen, query, setQuery };
}
