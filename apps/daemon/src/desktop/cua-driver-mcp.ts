import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { isRecord } from '@cairn/shared';
import { CairnPointer } from './cairn-pointer.js';
import {
  formatMcpToolResult,
  prepareCuaToolArguments,
  type RemoteSchemaInfo,
} from './cua-driver-tool-args.js';
import { MCP_CALL_TIMEOUT_MS, MCP_INIT_TIMEOUT_MS } from './cua-driver-tool-specs.js';
import { DesktopActs } from './desktop-acts.js';

export {
  isCuaDriverToolName,
  listCuaDriverMachineTools,
} from './cua-driver-tool-specs.js';

export interface CuaDesktopCaptureFrame {
  readonly width: number;
  readonly height: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly png: Buffer;
}

export interface CuaDriverMcpLaunchSpec {
  readonly binary: string;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly embeddedSocket?: string;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class CuaDriverMcpClient {
  private child: ChildProcess | null = null;
  private activeKey: string | null = null;
  private connecting: Promise<void> | null = null;
  private nextId = 1;
  private readBuf = '';
  private readDecoder = new StringDecoder('utf8');
  private initialized = false;
  private pointer: CairnPointer | null = null;
  private acts: DesktopActs | null = null;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly schemas = new Map<string, RemoteSchemaInfo>();

  private static readonly MAX_READ_BUF_CHARS = 32 * 1024 * 1024;

  private specKey(spec: CuaDriverMcpLaunchSpec): string {
    return `${spec.platform}:${spec.binary}:${spec.embeddedSocket ?? ''}`;
  }

  private mcpArgs(spec: CuaDriverMcpLaunchSpec): string[] {
    // Never launch raw `cua-driver serve` on macOS: `mcp` proxies to CuaDriver.app's com.trycua.driver
    // daemon (or an embedding host's explicit --embedded --socket), preserving TCC attribution.
    if (spec.embeddedSocket !== undefined && spec.embeddedSocket !== '') {
      return ['mcp', '--embedded', '--socket', spec.embeddedSocket];
    }
    return ['mcp'];
  }

  private async ensureConnected(spec: CuaDriverMcpLaunchSpec): Promise<void> {
    const key = this.specKey(spec);
    if (this.child !== null && this.child.exitCode === null && this.activeKey === key) {
      if (this.connecting !== null) {
        await this.connecting;
        if (
          this.initialized &&
          this.child !== null &&
          this.child.exitCode === null &&
          this.activeKey === key
        ) {
          return;
        }
      } else if (this.initialized) {
        return;
      }
    }
    await this.close();
    this.activeKey = key;
    const p = this.startSession(spec);
    this.connecting = p;
    try {
      await p;
    } finally {
      if (this.connecting === p) this.connecting = null;
    }
  }

  private async startSession(spec: CuaDriverMcpLaunchSpec): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...(spec.env ?? process.env),
      DO_NOT_TRACK: '1',
    };
    const child = spawn(spec.binary, this.mcpArgs(spec), {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
    });
    this.child = child;
    this.initialized = false;
    this.readBuf = '';
    this.readDecoder = new StringDecoder('utf8');
    this.schemas.clear();
    child.stdin?.on('error', () => {});

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        child.once('error', onError);
        child.once('spawn', () => {
          child.removeListener('error', onError);
          resolve();
        });
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (this.child !== child) return;
        this.readBuf += this.readDecoder.write(chunk);
        let idx = this.readBuf.indexOf('\n');
        while (idx >= 0) {
          const line = this.readBuf.slice(0, idx).trim();
          this.readBuf = this.readBuf.slice(idx + 1);
          if (line !== '') this.handleLine(line);
          idx = this.readBuf.indexOf('\n');
        }
        if (this.readBuf.length > CuaDriverMcpClient.MAX_READ_BUF_CHARS) {
          void this.close();
        }
      });

      const onExit = () => {
        if (this.child !== child) return;
        const tail = (this.readBuf + this.readDecoder.end()).trim();
        this.readBuf = '';
        if (tail !== '') this.handleLine(tail);
        this.child = null;
        this.activeKey = null;
        this.initialized = false;
        this.rejectAll(new Error('cua-driver mcp process exited'));
      };
      child.once('close', onExit);
      child.once('error', (err) => {
        if (this.child !== child) return;
        this.child = null;
        this.activeKey = null;
        this.initialized = false;
        this.rejectAll(err instanceof Error ? err : new Error(String(err)));
      });

      await this.sendRpc(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cairn-runner', version: '0.2.3' },
        },
        MCP_INIT_TIMEOUT_MS,
      );
      this.sendNotification('notifications/initialized', {});

      const listed = await this.sendRpc('tools/list', {}, MCP_INIT_TIMEOUT_MS);
      if (isRecord(listed) && Array.isArray(listed.tools)) {
        for (const item of listed.tools) {
          if (!isRecord(item) || typeof item.name !== 'string') continue;
          const inputSchema = isRecord(item.inputSchema) ? item.inputSchema : null;
          const props =
            inputSchema !== null && isRecord(inputSchema.properties)
              ? new Set(Object.keys(inputSchema.properties))
              : null;
          this.schemas.set(item.name, {
            properties: props,
            strict: inputSchema?.additionalProperties === false,
          });
        }
      }
      if (this.child !== child) {
        throw new Error('cua-driver mcp session replaced during initialization');
      }
      const call = (name: string, args: Record<string, unknown>) =>
        this.sendRpc('tools/call', { name, arguments: args }, MCP_INIT_TIMEOUT_MS);
      this.pointer = new CairnPointer({
        binary: spec.binary,
        env,
        hasTool: (name) => this.schemas.has(name),
        call,
      });
      this.acts = new DesktopActs(call);
      this.initialized = true;
    } catch (err) {
      if (this.child === child) {
        await this.close();
      } else if (child.exitCode === null) {
        try {
          child.stdin?.end();
        } catch (closeErr) {
          console.warn('[cua-driver-mcp] failed to close child stdin after init failure', {
            pid: child.pid,
            err: closeErr instanceof Error ? closeErr.message : String(closeErr),
          });
        }
        try {
          child.kill('SIGTERM');
        } catch (killErr) {
          const code =
            typeof killErr === 'object' && killErr !== null && 'code' in killErr
              ? killErr.code
              : undefined;
          if (code !== 'ESRCH') {
            console.warn('[cua-driver-mcp] failed to send SIGTERM to child after init failure', {
              pid: child.pid,
              err: killErr instanceof Error ? killErr.message : String(killErr),
            });
          }
        }
      }
      throw err;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'number') return;
    const entry = this.pending.get(parsed.id);
    if (entry === undefined) return;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    if (parsed.error !== undefined && parsed.error !== null) {
      const msg = isRecord(parsed.error)
        ? typeof parsed.error.message === 'string'
          ? parsed.error.message
          : 'cua-driver RPC error'
        : String(parsed.error);
      entry.reject(new Error(msg));
      return;
    }
    entry.resolve(parsed.result);
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private sendRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) {
      return Promise.reject(new Error('cua-driver mcp stdin is not connected'));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new Error('cua-driver tool call aborted'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(new Error('cua-driver tool call aborted'));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`cua-driver ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
        if (err) {
          if (this.pending.delete(id)) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        }
      });
    });
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async callTool(
    spec: CuaDriverMcpLaunchSpec,
    toolName: string,
    rawArgs: Readonly<Record<string, unknown>>,
    ctx: {
      scopeKey: string;
      signal: AbortSignal;
      allowDesktopScope?: boolean;
      recordingsRoot?: string;
    },
  ): Promise<string> {
    await this.ensureConnected(spec);
    const prepared = prepareCuaToolArguments(toolName, rawArgs, {
      scopeKey: ctx.scopeKey,
      platform: spec.platform,
      ...(ctx.allowDesktopScope !== undefined ? { allowDesktopScope: ctx.allowDesktopScope } : {}),
      ...(ctx.recordingsRoot !== undefined ? { recordingsRoot: ctx.recordingsRoot } : {}),
      ...(this.schemas.has(toolName) ? { remoteSchema: this.schemas.get(toolName) } : {}),
    });
    if (toolName === 'start_recording' && typeof prepared.output_dir === 'string') {
      await mkdir(prepared.output_dir, { recursive: true });
    }
    const session = typeof prepared.session === 'string' ? prepared.session : null;
    if (session !== null) {
      if (toolName === 'end_session') this.pointer?.ended(session);
      else await this.pointer?.dress(session);
      await this.acts?.starting(toolName, session, prepared);
    }
    const rawResult = await this.sendRpc(
      'tools/call',
      { name: toolName, arguments: prepared },
      MCP_CALL_TIMEOUT_MS,
      ctx.signal,
    );
    if (session !== null) await this.acts?.finished(toolName, session, prepared);
    return formatMcpToolResult(toolName, rawResult);
  }

  async captureDesktopFrame(
    spec: CuaDriverMcpLaunchSpec,
    maxDimension = 1280,
    signal?: AbortSignal,
  ): Promise<CuaDesktopCaptureFrame> {
    await this.ensureConnected(spec);
    const rawResult = await this.sendRpc(
      'tools/call',
      {
        name: 'get_desktop_state',
        arguments: { max_image_dimension: maxDimension, session: 'cairn-rfb-stream' },
      },
      15_000,
      signal,
    );
    if (!isRecord(rawResult) || rawResult.isError === true) {
      throw new Error('cua-driver get_desktop_state failed');
    }
    const structured = isRecord(rawResult.structuredContent) ? rawResult.structuredContent : {};
    let b64 =
      typeof structured.screenshot_png_b64 === 'string' ? structured.screenshot_png_b64 : '';
    if (b64 === '' && Array.isArray(rawResult.content)) {
      const imgPart = rawResult.content.find(
        (p): p is Record<string, unknown> =>
          isRecord(p) && p.type === 'image' && typeof p.data === 'string',
      );
      if (imgPart !== undefined && typeof imgPart.data === 'string') b64 = imgPart.data;
    }
    if (b64 === '') throw new Error('cua-driver get_desktop_state returned no PNG capture');
    const png = Buffer.from(b64, 'base64');
    // Read exact PNG IHDR dimensions (bytes 16..24) as authoritative fallback
    const ihdrW = png.length >= 24 ? png.readUInt32BE(16) : 1280;
    const ihdrH = png.length >= 24 ? png.readUInt32BE(20) : 720;
    const width =
      typeof structured.screenshot_width === 'number' && structured.screenshot_width > 0
        ? structured.screenshot_width
        : ihdrW;
    const height =
      typeof structured.screenshot_height === 'number' && structured.screenshot_height > 0
        ? structured.screenshot_height
        : ihdrH;
    const screenWidth =
      typeof structured.screen_width === 'number' && structured.screen_width > 0
        ? structured.screen_width
        : width;
    const screenHeight =
      typeof structured.screen_height === 'number' && structured.screen_height > 0
        ? structured.screen_height
        : height;
    return { width, height, screenWidth, screenHeight, png };
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.activeKey = null;
    this.connecting = null;
    this.pointer = null;
    this.acts = null;
    this.initialized = false;
    this.readBuf = '';
    this.readDecoder = new StringDecoder('utf8');
    this.schemas.clear();
    this.rejectAll(new Error('cua-driver mcp client closed'));
    if (child !== null && child.exitCode === null) {
      try {
        child.stdin?.end();
      } catch (err) {
        console.warn('[cua-driver-mcp] failed to close child stdin on close', {
          pid: child.pid,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        child.kill('SIGTERM');
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
        if (code !== 'ESRCH') {
          console.warn('[cua-driver-mcp] failed to send SIGTERM to child on close', {
            pid: child.pid,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
}
