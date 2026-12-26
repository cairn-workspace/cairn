import type { KeyEvent } from "nsh";

export type TypeToFocusOutcome = "ignored" | "focused-ime" | "focused-typed";

export interface TypeToFocusDeps {
  overlayOpen: boolean;
  hasTextSelection: boolean;
  composerFocused: boolean;
  focusComposer: () => void;
  appendText: (text: string) => void;
}

const isPrintableChar = (key: string): boolean => {
  if (key.length !== 1) return false;
  const code = key.charCodeAt(0);
  return code >= 0x20 && code !== 0x7f;
};

export function handleTypeToFocus(event: Pick<KeyEvent, "key" | "modifiers" | "isComposing" | "defaultPrevented">, deps: TypeToFocusDeps): TypeToFocusOutcome {
  if (event.defaultPrevented) return "ignored";
  if (deps.composerFocused || deps.overlayOpen || deps.hasTextSelection) return "ignored";
  if (event.modifiers.platform || event.modifiers.control || event.modifiers.alt) return "ignored";
  if (event.isComposing || event.key === "Process") {
    deps.focusComposer();
    return "focused-ime";
  }
  if (isPrintableChar(event.key)) {
    deps.focusComposer();
    deps.appendText(event.key);
    return "focused-typed";
  }
  return "ignored";
}
