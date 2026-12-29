export type RunningArrivalMode = "steer" | "interrupt" | "queue";

export function resolveRunningArrival(opts: {
  streamingProse: boolean;
  explicitMode?: RunningArrivalMode;
}): RunningArrivalMode {
  if (opts.explicitMode) return opts.explicitMode;
  return opts.streamingProse ? "interrupt" : "steer";
}
