import { context } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { t } from "../i18n";
import { selectionQuote } from "../store/app-store";

export interface TranscriptQuoteSnippet {
  msgId: string;
  text: string;
}

/** What one conversation does with quoted and selected words. Every message in it reads this from the context. */
export function createTranscriptQuote(
  source: () => string,
  onQuote: (snippet: TranscriptQuoteSnippet) => void,
  onBeforeSelect?: () => void,
) {
  return {
    onQuote,
    onSelectionChange: (e: {
      dragging?: boolean;
      text: string;
      start?: number;
      pageBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
    }) => {
      if (e.dragging) return;
      const text = e.text.trim();
      const key = source();
      if (text.length > 0) {
        onBeforeSelect?.();
        const start = e.start === undefined ? undefined : e.start + e.text.length - e.text.trimStart().length;
        selectionQuote.set({ source: key, text, start, pageBounds: e.pageBounds });
      } else if (selectionQuote()?.source === key) {
        selectionQuote.set(null);
      }
    },
    contextMenu: [
      { role: "copy" },
      { role: "selectAll" },
      { type: "separator" },
      {
        label: t("convPane.quoteFollowup"),
        symbol: "quote.bubble",
        onSelect: () => {
          const s = selectionQuote();
          const key = source();
          if (s && s.source === key) {
            selectionQuote.set(null);
            onQuote({ msgId: "menu", text: s.text });
          }
        },
      },
    ] satisfies MenuItem[],
  };
}

export const TranscriptQuoteContext = context<ReturnType<typeof createTranscriptQuote> | null>(null);
