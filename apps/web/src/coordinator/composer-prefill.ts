import { createContext } from 'react';

export const ComposerPrefillContext = createContext<((text: string) => void) | null>(null);
