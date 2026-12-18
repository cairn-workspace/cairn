import type { WebViewRef } from 'nsh';
import { eventScript } from '../core/bridge.js';

let current: WebViewRef | null = null;

export function setWebRef(ref: WebViewRef | null): void {
  current = ref;
}

export function webRef(): WebViewRef | null {
  return current;
}

export function emitToPage(name: string, payload: unknown): void {
  current?.injectJavaScript(eventScript(name, payload));
}
