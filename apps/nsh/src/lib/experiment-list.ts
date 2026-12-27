import type { I18nKey } from "../i18n";

export interface Experiment {
  readonly issue: number;
  readonly ends: string;
  readonly title: I18nKey;
  readonly detail: I18nKey;
}

export const EXPERIMENTS = {
  voiceTalk: { issue: 6678, ends: "2027-01-26", title: "experiments.voiceTalk", detail: "experiments.voiceTalk.detail" },
  mobileLive: { issue: 7227, ends: "2027-01-26", title: "experiments.mobileLive", detail: "experiments.mobileLive.detail" },
  relay: { issue: 7225, ends: "2027-01-26", title: "experiments.relay", detail: "experiments.relay.detail" },
} as const satisfies Record<string, Experiment>;

export type ExperimentId = keyof typeof EXPERIMENTS;

export const EXPERIMENT_IDS = Object.keys(EXPERIMENTS) as ExperimentId[];
