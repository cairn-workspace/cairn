import type { TracingConnection, TracingSettings, TracingTestResponse, TracingUpdateBody } from "../../../../packages/shared/src/tracing-settings";
import { cairnFetch } from "./http";
import type { HostConfig } from "./types";

export type { TracingConnection, TracingService, TracingSettings, TracingUpdateBody } from "../../../../packages/shared/src/tracing-settings";

const path = (teamId: string) => `/api/teams/${encodeURIComponent(teamId)}/tracing`;

export function fetchTracing(host: HostConfig, teamId: string): Promise<TracingSettings> {
  return cairnFetch(host, path(teamId));
}

export function putTracing(host: HostConfig, teamId: string, body: TracingUpdateBody): Promise<TracingSettings> {
  return cairnFetch(host, path(teamId), { method: "PUT", body });
}

export function testTracing(host: HostConfig, teamId: string, body: TracingConnection): Promise<TracingTestResponse> {
  return cairnFetch(host, `${path(teamId)}/test`, { method: "POST", body });
}
