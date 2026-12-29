import type { HostToolsTransportKind, RoleProfile } from '../engine/role-profile.js';

export interface HostToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly handler: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface HostResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly read: () => Promise<string>;
}

export interface HostToolsKernelRequest {
  readonly transport: HostToolsTransportKind;
  readonly id?: string | number | null | undefined;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

export interface HostToolsKernelResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface HostToolsKernel {
  readonly roleProfile: RoleProfile;
  isOpenReady(): boolean;
  resetOpenReadiness(): void;
  listAllowedToolNames(): readonly string[];
  handleRequest(request: HostToolsKernelRequest): Promise<HostToolsKernelResponse>;
}

export interface HostToolsKernelOptions {
  readonly roleProfile: RoleProfile;
  readonly tools: readonly HostToolDefinition[];
  readonly toolAllowlist?: readonly string[] | undefined;
  readonly resources?: readonly HostResourceDefinition[] | undefined;
}

export function createHostToolsKernel(options: HostToolsKernelOptions): HostToolsKernel {
  const allowSet = options.toolAllowlist !== undefined ? new Set(options.toolAllowlist) : null;
  const activeTools = new Map<string, HostToolDefinition>();
  for (const tool of options.tools) {
    if (allowSet !== null && !allowSet.has(tool.name)) continue;
    activeTools.set(tool.name, tool);
  }
  const activeResources = new Map<string, HostResourceDefinition>();
  for (const resource of options.resources ?? []) {
    activeResources.set(resource.uri, resource);
  }

  let openReady = false;

  return {
    roleProfile: options.roleProfile,
    isOpenReady(): boolean {
      return openReady;
    },
    resetOpenReadiness(): void {
      openReady = false;
    },
    listAllowedToolNames(): readonly string[] {
      return [...activeTools.keys()];
    },
    async handleRequest(request: HostToolsKernelRequest): Promise<HostToolsKernelResponse> {
      const id = request.id ?? null;
      if (request.method === 'initialize') {
        openReady = true;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: `cairn-host-tools-${options.roleProfile.role}`,
              version: '1.0.0',
            },
          },
        };
      }

      if (request.method === 'tools/list') {
        openReady = true;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [...activeTools.values()].map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        };
      }

      if (request.method === 'tools/call') {
        const name = typeof request.params?.name === 'string' ? request.params.name : '';
        const tool = activeTools.get(name);
        if (tool === undefined) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Tool not available for role "${options.roleProfile.role}": ${name}`,
            },
          };
        }
        const args =
          typeof request.params?.arguments === 'object' && request.params.arguments !== null
            ? (request.params.arguments as Record<string, unknown>)
            : {};
        try {
          const result = await tool.handler(args);
          return { jsonrpc: '2.0', id, result };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }

      if (request.method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: [...activeResources.values()].map((resource) => ({
              uri: resource.uri,
              name: resource.name,
              ...(resource.description !== undefined ? { description: resource.description } : {}),
              ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
            })),
          },
        };
      }

      if (request.method === 'resources/read') {
        const uri = typeof request.params?.uri === 'string' ? request.params.uri : '';
        const resource = activeResources.get(uri);
        if (resource === undefined) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `Resource not found: ${uri}`,
            },
          };
        }
        try {
          const text = await resource.read();
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: resource.uri,
                  ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
                  text,
                },
              ],
            },
          };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Method not found: ${request.method}`,
        },
      };
    },
  };
}
