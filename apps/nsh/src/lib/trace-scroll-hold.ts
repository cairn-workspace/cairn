const handlers = new Set<() => void>();

export function registerTraceScrollHold(handler: () => void): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

export function holdTraceScroll(): void {
  for (const handler of handlers) handler();
}
