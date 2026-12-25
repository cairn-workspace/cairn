export interface OptionDetail {
  id: string;
  label?: string;
  description?: string;
}

export interface LimitReset {
  id: string;
  status: "available" | "redeeming" | "redeemed" | "unknown";
  title?: string;
  expiresAt?: number;
}

export interface LimitResets {
  available: number;
  resets?: LimitReset[];
}

export interface InstallProgress {
  stageIndex: number;
  totalStages: number;
  step: string;
  phase: "started" | "progress" | "completed" | "failed";
  completed?: number;
  total?: number;
  unit?: "bytes" | "packages" | "percent";
  message?: string;
}
