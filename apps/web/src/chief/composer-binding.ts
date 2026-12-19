export interface ComposerBinding {
  draft: string;
  setDraft?: (value: string) => void;
  persisted?: true;
}

export function serverDraftBinding(
  draft: string,
  setDraft: ((value: string) => void) | undefined,
  persisted: boolean,
): ComposerBinding {
  if (setDraft === undefined) return { draft };
  return persisted ? { draft, setDraft, persisted: true } : { draft, setDraft };
}
