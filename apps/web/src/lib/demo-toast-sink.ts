type DemoToastSink = (message: string) => void;

let demoToastSink: DemoToastSink | null = null;
const pendingDemoToasts: string[] = [];

export function registerDemoToastSink(sink: DemoToastSink): () => void {
  demoToastSink = sink;
  while (pendingDemoToasts.length > 0) {
    const message = pendingDemoToasts.shift();
    if (message !== undefined) sink(message);
  }
  return () => {
    if (demoToastSink === sink) demoToastSink = null;
  };
}

export function notifyDemoToast(message: string): void {
  if (demoToastSink === null) {
    pendingDemoToasts.push(message);
    return;
  }
  demoToastSink(message);
}
