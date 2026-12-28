import { context } from "nsh";

export interface TranscriptQuoteSnippet {
  msgId: string;
  text: string;
}

export interface TranscriptQuoteHandler {
  onQuote: (snippet: TranscriptQuoteSnippet) => void;
}

export const TranscriptQuoteContext = context<TranscriptQuoteHandler | null>(null);
