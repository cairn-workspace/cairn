export interface OarHandoffTarget {
  machineId: string;
  name: string;
}

export interface OarHandoffResponse {
  sessionId: string;
  runEpoch: number;
  machineId: string;
  status: string;
  summaryKind?: string;
  brief?: string;
}

export interface TranscribeSessionResponse {
  channelId: string;
  machineId: string;
  machineName: string;
  wsPath: string;
  wsProtocols: string[];
  hintsCount: number;
  expiresAt: number;
}
