import { expect, test } from "nsh/test";
import {
  acquireAudioStream,
  computeKeyboardSpringSync,
  IOS_KEYBOARD_SPRING_CONFIG,
  IOS_KEYBOARD_SPRING_MS,
  probeMicCapability,
} from "../src/mobile/phone-voice-bridge";

test("N-3 probes granted, denied, simulator, and unavailable microphone capabilities cleanly", () => {
  expect(
    probeMicCapability({
      platformOs: "ios",
      present: () => true,
      allowed: () => true,
    }),
  ).toEqual({
    status: "granted",
    canCapture: true,
    category: "playAndRecord",
  });

  expect(
    probeMicCapability({
      platformOs: "ios",
      present: () => true,
      allowed: () => false,
    }),
  ).toEqual({
    status: "denied",
    canCapture: false,
    category: "ambient",
    reason: "not-allowed",
  });

  expect(
    probeMicCapability({
      platformOs: "ios",
      isSimulator: true,
      present: () => false,
      allowed: () => false,
    }),
  ).toEqual({
    status: "simulator",
    canCapture: false,
    category: "ambient",
    reason: "audio-capture",
  });

  expect(
    probeMicCapability({
      platformOs: "ios",
      present: () => {
        throw new Error("AVAudioSession unavailable");
      },
      allowed: () => true,
    }),
  ).toEqual({
    status: "unavailable",
    canCapture: false,
    category: "ambient",
    reason: "audio-capture",
  });
});

test("N-3 acquires audio stream with echo-cancel fallback, idempotent stop, and safe denied/simulator handling", () => {
  let rested = 0;
  const calls: boolean[] = [];
  const pcm = new Uint8Array([1, 2, 3, 4]);

  const granted = acquireAudioStream(
    {
      platformOs: "ios",
      present: () => true,
      allowed: () => true,
      listen: (echoFree) => {
        calls.push(echoFree);
        return !echoFree;
      },
      rest: () => {
        rested += 1;
      },
      level: () => 0.42,
      take: () => pcm,
    },
    { preferEchoCancellation: true },
  );

  expect(granted.ok).toBe(true);
  expect(granted.status).toBe("granted");
  expect(granted.echoFree).toBe(false);
  expect(calls).toEqual([true, false]);
  expect(granted.level()).toBe(0.42);
  expect(Array.from(granted.take())).toEqual([1, 2, 3, 4]);
  granted.stop();
  granted.stop();
  expect(rested).toBe(1);

  let listenCalled = false;
  const denied = acquireAudioStream({
    platformOs: "ios",
    present: () => true,
    allowed: () => false,
    listen: () => {
      listenCalled = true;
      return true;
    },
  });
  expect(denied.ok).toBe(false);
  expect(denied.status).toBe("denied");
  expect(denied.reason).toBe("not-allowed");
  expect(listenCalled).toBe(false);

  const simulator = acquireAudioStream({
    platformOs: "ios",
    isSimulator: true,
    present: () => false,
    allowed: () => false,
  });
  expect(simulator.ok).toBe(false);
  expect(simulator.status).toBe("simulator");
  expect(simulator.reason).toBe("audio-capture");
});

test("N-3 computes keyboardWillChangeFrame spring sync with single-frame height lock and safe-area inset", () => {
  expect(IOS_KEYBOARD_SPRING_MS).toBe(250);
  expect(IOS_KEYBOARD_SPRING_CONFIG.duration).toBe(250);

  const opened = computeKeyboardSpringSync(0, { height: 336 }, 34, false);
  expect(opened).toEqual({
    height: 336,
    visible: true,
    paddingBottom: 12,
    animate: true,
    durationMs: 250,
  });

  const locked = computeKeyboardSpringSync(336, { height: 336 }, 34, false);
  expect(locked.animate).toBe(false);
  expect(locked.durationMs).toBe(0);
  expect(locked.height).toBe(336);

  const resized = computeKeyboardSpringSync(336, { height: 390, durationMs: 280 }, 34, false);
  expect(resized).toEqual({
    height: 390,
    visible: true,
    paddingBottom: 12,
    animate: true,
    durationMs: 280,
  });

  const closed = computeKeyboardSpringSync(390, { height: 0 }, 34, false);
  expect(closed).toEqual({
    height: 0,
    visible: false,
    paddingBottom: 34,
    animate: true,
    durationMs: 250,
  });

  const reduced = computeKeyboardSpringSync(0, { height: 336 }, 34, true);
  expect(reduced.animate).toBe(false);
  expect(reduced.durationMs).toBe(0);

  const clamped = computeKeyboardSpringSync(0, { height: Number.NaN }, 20, false);
  expect(clamped.height).toBe(0);
  expect(clamped.visible).toBe(false);
  expect(clamped.paddingBottom).toBe(20);
});
