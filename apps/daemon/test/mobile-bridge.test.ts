import { describe, expect, it } from 'vitest';
import {
  createMobileMcpSimctlAdapter,
  createScrcpyAdbAdapter,
} from '../src/machine/mobile/mobile-adapters.js';
import type { MobileDeviceAdapter } from '../src/machine/mobile/mobile-bridge.js';
import {
  createMobileBridge,
  MobileControlConflictError,
} from '../src/machine/mobile/mobile-bridge.js';

function makeStubIphoneAdapter(deps: {
  callMcp: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  openH264Stream: (
    deviceId: string,
    onFrame: (frame: {
      codec: 'h264';
      width: number;
      height: number;
      keyframe: boolean;
      data: Uint8Array;
    }) => void,
  ) => Promise<{ stop: () => Promise<void> }>;
}): MobileDeviceAdapter {
  return {
    backend: 'iphone-use-mcp' as const,
    openStream: (
      deviceId: string,
      onFrame: (frame: {
        codec: 'h264';
        width: number;
        height: number;
        keyframe: boolean;
        data: Uint8Array;
      }) => void,
    ) => deps.openH264Stream(deviceId, onFrame),
    async sendInput(
      deviceId: string,
      command: {
        kind: string;
        x?: number;
        y?: number;
        fromX?: number;
        fromY?: number;
        toX?: number;
        toY?: number;
        durationMs?: number;
        text?: string;
      },
    ) {
      if (command.kind === 'tap') {
        await deps.callMcp('tap', { deviceId, x: command.x, y: command.y });
        return { ok: true };
      }
      if (command.kind === 'swipe') {
        await deps.callMcp('swipe', {
          deviceId,
          fromX: command.fromX,
          fromY: command.fromY,
          toX: command.toX,
          toY: command.toY,
          durationMs: command.durationMs,
        });
        return { ok: true };
      }
      if (command.kind === 'text') {
        await deps.callMcp('type_text', { deviceId, text: command.text });
        return { ok: true };
      }
      if (command.kind === 'screenshot') {
        const res = (await deps.callMcp('screenshot', { deviceId })) as { pngBase64?: string };
        return res?.pngBase64 ? { ok: true, screenshotBase64: res.pngBase64 } : { ok: true };
      }
      await deps.callMcp(command.kind, { deviceId });
      return { ok: true };
    },
  };
}

describe('daemon mobile live stream and control bridge', () => {
  it('manages session lifecycle, frame push, single-holder lock, and disconnect cleanup', async () => {
    const mcpCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const streamSink: {
      emit?: (frame: {
        codec: 'h264';
        width: number;
        height: number;
        keyframe: boolean;
        data: Uint8Array;
      }) => void;
    } = {};
    let streamClosed = 0;

    const iphoneAdapter = makeStubIphoneAdapter({
      callMcp: async (tool, args) => {
        mcpCalls.push({ tool, args });
        if (tool === 'screenshot') return { pngBase64: 'iVBORw0KGgo=' };
        return { ok: true };
      },
      openH264Stream: async (_deviceId, onFrame) => {
        streamSink.emit = onFrame;
        return {
          stop: async () => {
            streamClosed += 1;
          },
        };
      },
    });

    const bridge = createMobileBridge({ adapters: { 'iphone-use-mcp': iphoneAdapter } });
    const received: number[] = [];
    const session = await bridge.startSession({
      deviceId: 'iphone-udid-1',
      deviceKind: 'ios-device',
      hostOs: 'macos',
      onFrame: (frame) => received.push(frame.seq),
    });

    expect(streamSink.emit).toBeDefined();
    streamSink.emit?.({
      codec: 'h264',
      width: 1179,
      height: 2556,
      keyframe: true,
      data: new Uint8Array([0, 0, 0, 1, 0x65]),
    });
    expect(received).toEqual([1]);

    const agentLock = bridge.acquireControl(session.sessionId, 'agent', 'worker-1');
    expect(agentLock.ok).toBe(true);
    expect(agentLock.state.fence).toBe(1);

    const humanBlocked = bridge.acquireControl(session.sessionId, 'human', 'viewer-1');
    expect(humanBlocked.ok).toBe(false);

    const humanTakeover = bridge.acquireControl(session.sessionId, 'human', 'viewer-1', {
      forceTakeover: true,
    });
    expect(humanTakeover.ok).toBe(true);
    expect(humanTakeover.state.holder).toBe('human');
    expect(humanTakeover.state.fence).toBe(2);

    await expect(
      bridge.forwardInput(session.sessionId, {
        holder: 'agent',
        holderId: 'worker-1',
        command: { kind: 'tap', x: 0.5, y: 0.5 },
      }),
    ).rejects.toThrow(MobileControlConflictError);

    await bridge.forwardInput(session.sessionId, {
      holder: 'human',
      holderId: 'viewer-1',
      command: { kind: 'tap', x: 0.5, y: 0.25 },
    });
    await bridge.forwardInput(session.sessionId, {
      holder: 'human',
      holderId: 'viewer-1',
      command: { kind: 'home' },
    });
    const shot = await bridge.forwardInput(session.sessionId, {
      holder: 'human',
      holderId: 'viewer-1',
      command: { kind: 'screenshot' },
    });
    expect(shot.screenshotBase64).toBe('iVBORw0KGgo=');
    expect(mcpCalls.map((c) => c.tool)).toEqual(['tap', 'home', 'screenshot']);

    await bridge.handleDisconnect(session.sessionId);
    expect(streamClosed).toBe(1);
    expect(bridge.getSession(session.sessionId)).toBeUndefined();
    await bridge.stopSession(session.sessionId);
    expect(streamClosed).toBe(1);
  });

  it('forwards Android scrcpy/adb and iOS simulator Mobile MCP/simctl commands via external adapters', async () => {
    const adbCalls: string[][] = [];
    const scrcpyAdapter = createScrcpyAdbAdapter({
      execAdb: async (args) => {
        adbCalls.push([...args]);
        return new Uint8Array([137, 80, 78, 71]);
      },
      openScrcpyStream: async () => ({ stop: async () => {} }),
      screenDimensions: () => ({ width: 1080, height: 2400 }),
    });

    const simctlCalls: string[][] = [];
    const mobileMcpCalls: string[] = [];
    const simAdapter = createMobileMcpSimctlAdapter({
      execSimctl: async (args) => {
        simctlCalls.push([...args]);
        return new Uint8Array([137, 80, 78, 71]);
      },
      callMobileMcp: async (tool) => {
        mobileMcpCalls.push(tool);
        return { ok: true };
      },
      openSnapshotStream: async () => ({ stop: async () => {} }),
    });

    const bridge = createMobileBridge({
      adapters: {
        'scrcpy-adb': scrcpyAdapter,
        'mobile-mcp-simctl': simAdapter,
      },
    });

    const android = await bridge.startSession({
      deviceId: 'emulator-5554',
      deviceKind: 'android-emulator',
      hostOs: 'linux',
    });
    bridge.acquireControl(android.sessionId, 'human', 'u1');
    await bridge.forwardInput(android.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'tap', x: 0.5, y: 0.5 },
    });
    await bridge.forwardInput(android.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'swipe', fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2, durationMs: 250 },
    });
    await bridge.forwardInput(android.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'text', text: 'hello world' },
    });
    await bridge.forwardInput(android.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'back' },
    });
    await bridge.forwardInput(android.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'home' },
    });
    await bridge.forwardInput(android.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'screenshot' },
    });

    expect(adbCalls[0]).toEqual(['-s', 'emulator-5554', 'shell', 'input', 'tap', '540', '1200']);
    expect(adbCalls[1]).toEqual([
      '-s',
      'emulator-5554',
      'shell',
      'input',
      'swipe',
      '540',
      '1920',
      '540',
      '480',
      '250',
    ]);
    expect(adbCalls[2]).toEqual(['-s', 'emulator-5554', 'shell', 'input', 'text', 'hello%sworld']);
    expect(adbCalls[3]).toEqual(['-s', 'emulator-5554', 'shell', 'input', 'keyevent', '4']);
    expect(adbCalls[4]).toEqual(['-s', 'emulator-5554', 'shell', 'input', 'keyevent', '3']);
    expect(adbCalls[5]).toEqual(['-s', 'emulator-5554', 'exec-out', 'screencap', '-p']);

    const sim = await bridge.startSession({
      deviceId: 'SIM-UUID-1',
      deviceKind: 'ios-simulator',
      hostOs: 'macos',
    });
    bridge.acquireControl(sim.sessionId, 'agent', 'a1');
    await bridge.forwardInput(sim.sessionId, {
      holder: 'agent',
      holderId: 'a1',
      command: { kind: 'tap', x: 0.2, y: 0.3 },
    });
    await bridge.forwardInput(sim.sessionId, {
      holder: 'agent',
      holderId: 'a1',
      command: { kind: 'screenshot' },
    });
    expect(mobileMcpCalls).toEqual(['tap']);
    expect(simctlCalls).toEqual([['io', 'SIM-UUID-1', 'screenshot', '-']]);

    await bridge.stopSession(android.sessionId);
    await bridge.stopSession(sim.sessionId);
  });

  it('closes all active sessions during runner shutdown', async () => {
    let closed = 0;
    const bridge = createMobileBridge({
      adapters: {
        'iphone-use-mcp': makeStubIphoneAdapter({
          callMcp: async () => ({ ok: true }),
          openH264Stream: async () => ({
            stop: async () => {
              closed += 1;
            },
          }),
        }),
      },
    });
    const session = await bridge.startSession({
      deviceId: 'iphone-udid-2',
      deviceKind: 'ios-device',
      hostOs: 'macos',
    });
    await bridge.close();
    expect(closed).toBe(1);
    expect(bridge.getSession(session.sessionId)).toBeUndefined();
  });
});
