import type { WebSearchConfigResponse, WebSearchTestBody, WebSearchTestResponse, WebSearchUpdateBody } from "../../../../packages/shared/src/tools/web-search";
import { teamWebSearchPath } from "../../../../packages/shared/src/protocol/client-api/index";
import { cairnFetch } from "./http";
import type { HostConfig } from "./types";

export type { WebProvider, WebSearchConfigResponse, WebSearchProviderStatus, WebSearchUpdateBody } from "../../../../packages/shared/src/tools/web-search";

const path = (teamId: string) => teamWebSearchPath(teamId);

export function fetchWebSearch(host: HostConfig, teamId: string): Promise<WebSearchConfigResponse> {
  return cairnFetch(host, path(teamId));
}

export function putWebSearch(host: HostConfig, teamId: string, body: WebSearchUpdateBody): Promise<WebSearchConfigResponse> {
  return cairnFetch(host, path(teamId), { method: "PUT", body });
}

export function testWebSearch(host: HostConfig, teamId: string, body: Omit<WebSearchTestBody, "query">): Promise<WebSearchTestResponse> {
  return cairnFetch(host, `${path(teamId)}/test`, { method: "POST", body });
}
