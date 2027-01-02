import { expect, test } from "nsh/test";
import { createQuotaEnsureGate, type QuotaEnsureBody } from "../src/lib/quota-ensure";

interface SentRecord {
  t: number;
  body: QuotaEnsureBody;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("createQuotaEnsureGate coalesces open within 30s, foreground within 10m, manual resets both anchors, never self-schedules", () => {
  let clock = 1_000_000;
  const sent: SentRecord[] = [];
  const gate = createQuotaEnsureGate({
    now: () => clock,
    post: async (body) => {
      sent.push({ t: clock, body });
    },
  });

  expect(gate.open("panel_open")).toBe(true);
  clock += 10_000;
  expect(gate.open("tray_open")).toBe(false);
  expect(gate.foreground()).toBe(false);
  clock += 25_000; // t + 35s (>30s, <10m)
  expect(gate.open("tray_open", ["m1"])).toBe(true);
  clock += 20 * 60_000; // 20m later
  expect(gate.foreground()).toBe(true);
  clock += 5_000;
  expect(gate.open("panel_open")).toBe(false);
  expect(gate.manual()).toBe(true);
  clock += 29_999;
  expect(gate.open("panel_open")).toBe(false);
  clock += 1;
  expect(gate.open("panel_open")).toBe(true);

  expect(sent.length).toBe(5);
  expect(sent[1]?.body).toEqual({ trigger: "tray_open", machineIds: ["m1"] });
  expect(sent[2]?.body).toEqual({ trigger: "workbench_visible" });
  expect(sent[3]?.body).toEqual({ trigger: "manual_refresh" });
});

test("createQuotaEnsureGate never self-fires from clock advancement alone without a caller event", async () => {
  let clock = 0;
  let calls = 0;
  const gate = createQuotaEnsureGate({
    now: () => clock,
    post: async () => {
      calls += 1;
    },
  });
  gate.open("panel_open");
  expect(calls).toBe(1);
  clock += 3_600_000;
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(gate.foreground()).toBe(true);
  expect(calls).toBe(2);
});

test("seeded randomized interleaving property test matches reference oracle and cooldown invariants", () => {
  for (const seed of [7845, 42, 99991, 20261228]) {
    const rand = mulberry32(seed);
    let clock = 500_000;
    const actual: SentRecord[] = [];
    const expected: SentRecord[] = [];
    let oracleAny: number | null = null;
    let oracleUnscoped: number | null = null;
    const oracleMachine = new Map<string, number>();
    const gate = createQuotaEnsureGate({
      now: () => clock,
      post: async (body) => {
        actual.push({ t: clock, body });
      },
    });

    for (let step = 0; step < 2000; step += 1) {
      clock += (step & 15) === 0 ? Math.floor(rand() * 900_000) + 1 : Math.floor(rand() * 40_000);
      const op = Math.floor(rand() * 5);
      if (op <= 1) {
        const trigger = op === 0 ? "panel_open" : "tray_open";
        const r = rand();
        const ids = r > 0.66 ? ["m1"] : r > 0.33 ? ["m2"] : undefined;
        const fired = gate.open(trigger, ids);
        if (ids) {
          const prev = oracleMachine.get(ids[0]!);
          const should = prev === undefined || clock - prev >= 30_000;
          expect(fired).toBe(should);
          if (should) {
            expected.push({ t: clock, body: { trigger, machineIds: ids } });
            oracleMachine.set(ids[0]!, clock);
            oracleAny = clock;
          }
        } else {
          const should = oracleUnscoped === null || clock - oracleUnscoped >= 30_000;
          expect(fired).toBe(should);
          if (should) {
            expected.push({ t: clock, body: { trigger } });
            oracleUnscoped = clock;
            oracleAny = clock;
          }
        }
      } else if (op <= 3) {
        const fired = gate.foreground();
        const should = oracleAny === null || clock - oracleAny >= 600_000;
        expect(fired).toBe(should);
        if (should) {
          expected.push({ t: clock, body: { trigger: "workbench_visible" } });
          oracleUnscoped = clock;
          oracleAny = clock;
        }
      } else {
        expect(gate.manual()).toBe(true);
        expected.push({ t: clock, body: { trigger: "manual_refresh" } });
        oracleUnscoped = clock;
        oracleAny = clock;
      }
    }
    expect(actual).toEqual(expected);
  }
});

test("multi-sibling gate negative control: sibling gate state never cross-suppresses", () => {
  let clock = 10_000;
  const aSent: string[] = [];
  const bSent: string[] = [];
  const gA = createQuotaEnsureGate({ now: () => clock, post: async (b) => { aSent.push(b.trigger); } });
  const gB = createQuotaEnsureGate({ now: () => clock, post: async (b) => { bSent.push(b.trigger); } });

  gA.open("panel_open");
  for (let i = 0; i < 20; i += 1) gA.open("panel_open");
  expect(gA.foreground()).toBe(false);
  expect(aSent.length).toBe(1);
  expect(bSent.length).toBe(0);

  expect(gB.open("panel_open")).toBe(true);
  expect(bSent).toEqual(["panel_open"]);
  clock += 31_000;
  expect(gB.foreground()).toBe(false);
  expect(gA.foreground()).toBe(false);
  clock += 600_000;
  expect(gB.foreground()).toBe(true);
  expect(gA.foreground()).toBe(true);
  expect(aSent.length).toBe(2);
  expect(bSent.length).toBe(2);
});

test("rejected post is swallowed silently and still advances cooldown anchor to prevent retry storms", async () => {
  let clock = 0;
  let calls = 0;
  const gate = createQuotaEnsureGate({
    now: () => clock,
    post: async () => {
      calls += 1;
      throw new Error("network down");
    },
  });
  expect(gate.open("panel_open")).toBe(true);
  await Promise.resolve();
  clock += 5_000;
  expect(gate.open("panel_open")).toBe(false);
  expect(calls).toBe(1);
});

test("createQuotaEnsureGate coalesces per machine without dropping another machine or sidebar after models", () => {
  let clock = 1_000_000;
  const sent: SentRecord[] = [];
  const gate = createQuotaEnsureGate({
    now: () => clock,
    post: async (body) => {
      sent.push({ t: clock, body });
    },
  });

  expect(gate.open("panel_open")).toBe(true);
  clock += 5_000;
  expect(gate.open("panel_open", ["m1"])).toBe(true);
  clock += 5_000;
  expect(gate.open("panel_open", ["m2"])).toBe(true);
  clock += 5_000;
  expect(gate.open("panel_open", ["m1"])).toBe(false);
  expect(gate.open("panel_open", ["m1", "m3"])).toBe(true);
  expect(gate.foreground()).toBe(false);
  clock += 600_000;
  expect(gate.foreground()).toBe(true);

  expect(sent.map((entry) => entry.body)).toEqual([
    { trigger: "panel_open" },
    { trigger: "panel_open", machineIds: ["m1"] },
    { trigger: "panel_open", machineIds: ["m2"] },
    { trigger: "panel_open", machineIds: ["m3"] },
    { trigger: "workbench_visible" },
  ]);
});
