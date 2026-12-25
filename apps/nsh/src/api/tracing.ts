import { teamTracingPath, teamTracingTestPath } from "../../../../packages/shared/src/client-api/index";
import type { TracingConnection, TracingSettings, TracingTestResponse, TracingUpdateBody } from "../../../../packages/shared/src/tracing-settings";
import { cairnFetch } from "./http";
import type { HostConfig } from "./types";

export type { TracingConnection, TracingService, TracingSettings, TracingUpdateBody } from "../../../../packages/shared/src/tracing-settings";

export function fetchTracing(host: HostConfig, teamId: string): Promise<TracingSettings> {
  return cairnFetch(host, teamTracingPath(teamId));
}

export function putTracing(host: HostConfig, teamId: string, body: TracingUpdateBody): Promise<TracingSettings> {
  return cairnFetch(host, teamTracingPath(teamId), { method: "PUT", body });
}

export function testTracing(host: HostConfig, teamId: string, body: TracingConnection): Promise<TracingTestResponse> {
  return cairnFetch(host, teamTracingTestPath(teamId), { method: "POST", body });
}
