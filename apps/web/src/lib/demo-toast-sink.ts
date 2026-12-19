type DemoToastSink = (message: string) => void;

let demoToastSink: DemoToastSink | null = null;

export function registerDemoToastSink(sink: DemoToastSink): () => void {
  demoToastSink = sink;
  return () => {
    if (demoToastSink === sink) demoToastSink = null;
  };
}

export function notifyDemoToast(message: string): void {
  demoToastSink?.(message);
}
