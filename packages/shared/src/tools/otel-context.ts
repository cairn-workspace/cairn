export interface StepOtelContext {
  traceId: string;
  stepSpanId: string;
  tracesUrl: string;
  headers: Record<string, string>;
  environment?: string;
}
