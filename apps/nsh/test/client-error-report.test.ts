import { expect, test } from "nsh/test";
import { FEEDBACK_API_OPS } from "../../../packages/shared/src/protocol/client-api/ops-feedback";
import { feedbackSubmitBodySchema } from "../../../packages/shared/src/tools/remote-access";
import { RequestError } from "../src/lib/request-error";
import {
  createClientErrorReporter,
  type ClientErrorReporterDeps,
  type ErrorReportSubmitInput,
  type ErrorReportSubmitResult,
  ERROR_REPORT_DEDUP_WINDOW_MS,
  ERROR_REPORT_SPOOL_MAX,
} from "../src/lib/client-error-report";
import { errorReportStatus } from "../src/lib/client-error-report";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

const KEY = STORAGE_KEYS.ERROR_AUTO_REPORT_STATE;

function makeKv() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: async (k: string) => map.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

interface PersistedView {
  enabled: boolean;
  spool: Array<{ reportId: string; dedupKey: string; clientLogs?: string }>;
  lastFailed: { reportId: string } | null;
}

function readPersisted(map: Map<string, string>): PersistedView {
  const raw = map.get(KEY);
  if (!raw) return { enabled: true, spool: [], lastFailed: null };
  return JSON.parse(raw) as PersistedView;
}

function makeHarness(over: Partial<ClientErrorReporterDeps> = {}) {
  const kv = makeKv();
  const sent: ErrorReportSubmitInput[] = [];
  let clock = Date.UTC(2026, 11, 29, 12, 0, 0);
  let counter = 0;
  const submitImpl: ClientErrorReporterDeps["submit"] = async (input) => {
    sent.push(input);
    return {
      status: "sent" as const,
      issueUrl: "https://github.com/cairn-workspace/cairn/issues/4321",
      issueNumber: 4321,
    };
  };
  const probeImpl: ClientErrorReporterDeps["probe"] = async () => null;
  const deps: ClientErrorReporterDeps = {
    kv: { getItem: kv.getItem, setItem: kv.setItem },
    now: () => clock,
    platformOs: "windows",
    archName: "x86_64",
    osVersion: "10.0.26100",
    submit: (input) => submitImpl(input),
    probe: (id) => probeImpl(id),
    createReportId: () => {
      counter += 1;
      return `err_test_${counter.toString().padStart(4, "0")}`;
    },
    ...over,
  };
  // Allow tests to rebind closures after overriding submit/probe.
  const reporter = createClientErrorReporter(deps);
  const setSubmit = (fn: ClientErrorReporterDeps["submit"]) => {
    deps.submit = fn;
  };
  return {
    kv,
    deps,
    reporter,
    setSubmit,
    setProbe: (fn: ClientErrorReporterDeps["probe"]) => {
      deps.probe = fn;
    },
    advanceMs: (ms: number) => {
      clock += ms;
    },
    sent,
  };
}

test("2A defaults to ON and sends redacted win32-x64 clientContext and clientLogs through server contract", async () => {
  const h = makeHarness();
  const rawError =
    `EPERM rename C:\\Users\\AliceWin\\AppData\\Local\\Cairn\\Cairn.exe failed token=sk-${"abcdef1234567890"} ` +
    'Bearer abcdefghijklmnop https://cairne.org/auth?token=supersecretval cookie=sid=privatecookie';
  const detail =
    'at C:\\Users\\AliceWin\\src\\updater.ts:12 Authorization: ghp_1234567890abcdefghij ' +
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart {"password":"hunter2pass"}';

  await h.reporter.reportFailure(
    { source: "update", errorSummary: rawError, technicalDetail: detail },
    { appVersion: "0.1.9803", channel: "Stable" },
  );

  expect(h.sent.length).toBe(1);
  const payload = h.sent[0];
  expect(payload.includeLogs).toBe(true);
  expect(payload.clientContext).toEqual({
    platform: "win32",
    arch: "x64",
    osVersion: "11",
    appVersion: "0.1.9803",
    channel: "Stable",
  });
  expect(payload.errorSummary.length).toBeGreaterThan(10);
  expect(payload.errorSummary.length <= 400).toBe(true);
  expect(payload.clientLogs && payload.clientLogs.length <= 12_000).toBe(true);

  const allOutgoing = JSON.stringify(payload);
  for (const secret of [
    "AliceWin",
    "sk-abcdef",
    "Bearer abcdef",
    "supersecretval",
    "privatecookie",
    "ghp_123456",
    "hunter2pass",
    "eyJhbGciOiJIUzI1NiJ9",
  ]) {
    expect(allOutgoing.includes(secret)).toBe(false);
  }
  expect(allOutgoing).toContain("win32");
  expect(readPersisted(h.kv.map).spool.length).toBe(0);

  // Wire contract: ops-feedback buildBody must preserve clientContext/clientLogs and pass strict server schema.
  const op = FEEDBACK_API_OPS.find((entry) => entry.id === "feedback.submit");
  expect(op).toBeDefined();
  const body = op?.buildBody ? op.buildBody({ ...payload }) : null;
  const parsed = feedbackSubmitBodySchema.parse(body);
  expect(parsed.clientContext?.platform).toBe("win32");
  expect(parsed.clientContext?.arch).toBe("x64");
  expect(parsed.clientContext?.appVersion).toBe("0.1.9803");
  expect(typeof parsed.clientLogs === "string" && parsed.clientLogs.length > 0).toBe(true);

  // Darwin + aarch64 normalization too.
  const mac = makeHarness({ platformOs: "macos", archName: "aarch64" });
  await mac.reporter.reportFailure(
    { source: "local-host", errorSummary: "Local host runner failed to start" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(mac.sent[0].clientContext?.platform).toBe("darwin");
  expect(mac.sent[0].clientContext?.arch).toBe("arm64");
});

test("24h cooldown deduplicates normalized summaries with volatile hex/uuids/pids, then expires", async () => {
  const h = makeHarness();
  await h.reporter.reportFailure(
    { source: "update", errorSummary: "Update failed EPERM os error 5 file=0x7ffa19ab uuid=3f2504e0-4f89-11d3-9a0c-0305e82c3301 pid=41822" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(h.sent.length).toBe(1);
  const firstId = h.sent[0].reportId;

  // Same normalized summary but different UUID, hex address and PID inside the same 24h window.
  await h.reporter.reportFailure(
    { source: "update", errorSummary: "Update failed EPERM os error 5 file=0x1234abcd uuid=9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d pid=99281" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(h.sent.length).toBe(1);
  expect(readPersisted(h.kv.map).spool.length).toBe(0);

  // Different appVersion is a different cooldown bucket.
  await h.reporter.reportFailure(
    { source: "update", errorSummary: "Update failed EPERM os error 5 file=0x7ffa19ab" },
    { appVersion: "0.1.9900", channel: "Stable" },
  );
  expect(h.sent.length).toBe(2);

  // Past the 24h window for the first bucket, it is allowed again with a fresh reportId.
  h.advanceMs(ERROR_REPORT_DEDUP_WINDOW_MS + 1000);
  await h.reporter.reportFailure(
    { source: "update", errorSummary: "Update failed EPERM os error 5 file=0x7ffa19ab" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(h.sent.length).toBe(3);
  expect(h.sent[2].reportId !== firstId).toBe(true);
});

test("offline failures stay bounded at 20 spool items and flush in order once reachable", async () => {
  const h = makeHarness();
  h.setSubmit(async () => {
    throw new RequestError(0, "network unreachable");
  });
  h.setProbe(async () => null);

  for (let i = 0; i < 25; i += 1) {
    const tag = `${String.fromCharCode(65 + Math.floor(i / 5))}${String.fromCharCode(65 + (i % 5))}`;
    await h.reporter.reportFailure(
      { source: "update", errorSummary: `offline install failure code ${tag} os error 5` },
      { appVersion: "0.1.9803", channel: "Stable" },
    );
  }

  const offlineState = readPersisted(h.kv.map);
  expect(offlineState.spool.length).toBe(ERROR_REPORT_SPOOL_MAX);
  expect(offlineState.spool.length).toBe(20);

  // Repeated flushes while still offline never exceed cap or duplicate ids/keys.
  await h.reporter.flushPending();
  const afterFlushOffline = readPersisted(h.kv.map);
  expect(afterFlushOffline.spool.length).toBe(20);
  expect(new Set(afterFlushOffline.spool.map((s) => s.reportId)).size).toBe(20);
  expect(new Set(afterFlushOffline.spool.map((s) => s.dedupKey)).size).toBe(20);

  // Reconnect: server accepts all queued items.
  const delivered: string[] = [];
  h.setSubmit(async (input) => {
    delivered.push(input.reportId);
    return { status: "queued", issueUrl: null, issueNumber: null };
  });
  await h.reporter.flushPending();
  expect(delivered.length).toBe(20);
  expect(readPersisted(h.kv.map).spool.length).toBe(0);
});

test("422 and server rejected leave auto spool permanently; manual retry reuses reportId without auto loop", async () => {
  const h = makeHarness();
  const modes: string[] = ["422"];
  const calls: Array<{ reportId: string; mode: string }> = [];
  h.setSubmit(async (input) => {
    const mode = modes[0];
    calls.push({ reportId: input.reportId, mode });
    if (mode === "422") throw new RequestError(422, "schema rejected");
    if (mode === "offline") throw new RequestError(0, "offline");
    return { status: "sent", issueUrl: "https://github.com/cairn-workspace/cairn/issues/777", issueNumber: 777 };
  });
  let probeCalls = 0;
  h.setProbe(async () => {
    probeCalls += 1;
    return "rejected";
  });

  await h.reporter.reportFailure(
    { source: "update", errorSummary: "inno rename access denied os error 5" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(calls.length).toBe(1);
  expect(probeCalls).toBe(0);
  expect(readPersisted(h.kv.map).spool.length).toBe(0);
  expect(readPersisted(h.kv.map).lastFailed?.reportId).toBe(calls[0].reportId);
  expect(errorReportStatus().kind).toBe("failed");

  // Automatic flushes never touch a 422-rejected item.
  await h.reporter.flushPending();
  await h.reporter.flushPending();
  expect(calls.length).toBe(1);

  // Manual retry 1 fails offline: still never returns to auto spool, same reportId retained.
  modes[0] = "offline";
  await h.reporter.retryLastFailed();
  expect(calls.length).toBe(2);
  expect(calls[1].reportId).toBe(calls[0].reportId);
  await h.reporter.flushPending();
  expect(calls.length).toBe(2);

  // Manual retry 2 succeeds and clears lastFailed.
  modes[0] = "ok";
  await h.reporter.retryLastFailed();
  expect(calls.length).toBe(3);
  expect(calls[2].reportId).toBe(calls[0].reportId);
  expect(readPersisted(h.kv.map).lastFailed).toBe(null);
  expect(errorReportStatus().kind).toBe("sent");

  // Ambiguous 5xx where probe discovers server rejected also leaves auto spool.
  const h2 = makeHarness();
  h2.setSubmit(async () => {
    throw new RequestError(503, "bad gateway");
  });
  h2.setProbe(async () => "rejected");
  await h2.reporter.reportFailure(
    { source: "update", errorSummary: "host start failure 5xx rejected by server" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(readPersisted(h2.kv.map).spool.length).toBe(0);
});

test("ambiguous 5xx resolved by probe does not resend; server queued response clears local spool", async () => {
  const h = makeHarness();
  let submitCalls = 0;
  h.setSubmit(async () => {
    submitCalls += 1;
    throw new RequestError(503, "gateway timeout after server accepted");
  });
  h.setProbe(async (id): Promise<ErrorReportSubmitResult> => ({
    status: "sent",
    issueNumber: 8888,
    issueUrl: "https://github.com/cairn-workspace/cairn/issues/8888",
  }));
  await h.reporter.reportFailure(
    { source: "update", errorSummary: "update download timeout 503 case A" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(submitCalls).toBe(1);
  expect(readPersisted(h.kv.map).spool.length).toBe(0);
  expect(errorReportStatus().kind).toBe("sent");

  const h3 = makeHarness();
  h3.setSubmit(async () => ({ status: "queued", issueUrl: null, issueNumber: null }));
  await h3.reporter.reportFailure(
    { source: "update", errorSummary: "update swap delayed case B" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(readPersisted(h3.kv.map).spool.length).toBe(0);
  expect(errorReportStatus().kind).toBe("sent");
});

test("turning consent off discards spool across sibling instances sharing storage", async () => {
  const kv = makeKv();
  const sent: ErrorReportSubmitInput[] = [];
  let online = false;
  const offlineDeps = (seed: string): ClientErrorReporterDeps => ({
    kv: { getItem: kv.getItem, setItem: kv.setItem },
    now: () => 1_700_000_000_000,
    platformOs: "windows",
    archName: "x86_64",
    osVersion: "10.0",
    submit: async (input) => {
      if (!online) throw new RequestError(0, "offline");
      sent.push(input);
      return { status: "sent", issueUrl: null, issueNumber: null };
    },
    probe: async () => null,
    createReportId: (() => {
      let n = 0;
      return () => `err_${seed}_${(n += 1).toString().padStart(4, "0")}`;
    })(),
  });
  const a = createClientErrorReporter(offlineDeps("aa"));
  const b = createClientErrorReporter(offlineDeps("bb"));

  for (let i = 0; i < 3; i += 1) {
    await a.reportFailure(
      { source: "update", errorSummary: `offline alpha-${String.fromCharCode(97 + i)} failure` },
      { appVersion: "0.1.1", channel: "Stable" },
    );
  }
  expect(readPersisted(kv.map).spool.length).toBe(3);

  // Sibling b turns consent off while a is idle.
  await b.setEnabled(false);
  expect(readPersisted(kv.map).spool.length).toBe(0);
  expect(readPersisted(kv.map).enabled).toBe(false);

  // a also reads persisted disabled flag and never sends.
  online = true;
  await a.flushPending();
  await a.reportFailure(
    { source: "update", errorSummary: "should never be sent while disabled" },
    { appVersion: "0.1.1", channel: "Stable" },
  );
  expect(sent.length).toBe(0);

  // Re-enable: subsequent failures send normally.
  await b.setEnabled(true);
  await a.reportFailure(
    { source: "update", errorSummary: "post re-enable distinct failure" },
    { appVersion: "0.1.1", channel: "Stable" },
  );
  expect(sent.length).toBe(1);
});
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("two sibling coordinators keep bounded spool and unique dedup keys under seeded interleavings", async () => {
  for (const seed of [11, 42, 8008, 20261229]) {
    const rand = mulberry32(seed);
    const kv = makeKv();
    const rejectedReportIds = new Set<string>();
    let seq = 0;
    let online = true;

    const makeEntity = (label: string) => {
      let localRid = 0;
      return createClientErrorReporter({
        kv: {
          // Storage serializes issued operations; values resolve asynchronously.
          getItem: async (k) => {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            return kv.getItem(k);
          },
          setItem: async (k, v) => {
            kv.setItem(k, v);
          },
        },
        now: () => 1_700_000_000_000 + Math.floor(rand() * 1000),
        platformOs: "windows",
        archName: "x86_64",
        osVersion: "10.0",
        submit: async (input) => {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.floor(rand() * 3)));
          if (!online) throw new RequestError(0, "offline");
          const roll = rand();
          if (roll < 0.12) {
            rejectedReportIds.add(input.reportId);
            throw new RequestError(422, "validation failed");
          }
          if (roll < 0.35) throw new RequestError(503, "server busy");
          return { status: "sent", issueUrl: null, issueNumber: null };
        },
        probe: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (!online) return null;
          return rand() < 0.5 ? { status: "sent", issueUrl: null, issueNumber: null } : null;
        },
        createReportId: () => {
          localRid += 1;
          seq += 1;
          return `err_${label}_${seq}_${localRid}`;
        },
      });
    };

    const siblings = [makeEntity("w1"), makeEntity("w2")];
    const templates = ["os error 5 rename denied", "epipe write lock busy", "manifest timeout", "signature mismatch", "disk full"];

    for (let step = 0; step < 70; step += 1) {
      const pick = Math.floor(rand() * siblings.length);
      const actor = siblings[pick];
      const op = Math.floor(rand() * 6);
      online = rand() < 0.75;
      if (op <= 2) {
        const tpl = templates[Math.floor(rand() * templates.length)];
        await actor.reportFailure(
          { source: "update", errorSummary: `seeded ${tpl} variant-${step % 4}` },
          { appVersion: "0.1.9803", channel: "Stable" },
        );
      } else if (op === 3) {
        await actor.flushPending();
      } else if (op === 4) {
        await actor.setEnabled(rand() < 0.85);
      } else {
        await actor.retryLastFailed();
      }

      const state = readPersisted(kv.map);
      expect(state.spool.length <= ERROR_REPORT_SPOOL_MAX).toBe(true);
      const ids = state.spool.map((s) => s.reportId);
      const keys = state.spool.map((s) => s.dedupKey);
      expect(new Set(ids).size).toBe(ids.length);
      expect(new Set(keys).size).toBe(keys.length);
      // Any id currently in auto spool must never be an already-422-rejected report id.
      for (const id of ids) {
        expect(rejectedReportIds.has(id)).toBe(false);
      }
    }
  }
});

test("concurrent sibling flush + new 422 reject never resurrects a removed reportId into auto spool", async () => {
  const kv = makeKv();
  const slowGate: { release: (() => void) | null } = { release: null };
  const attempts: string[] = [];
  const makeSibling = (seed: string, failMode: "timeout503" | "reject422") =>
    createClientErrorReporter({
      kv: { getItem: kv.getItem, setItem: kv.setItem },
      now: () => 1_700_000_000_000,
      platformOs: "windows",
      archName: "x86_64",
      osVersion: "10.0",
      submit: async (input) => {
        attempts.push(`${seed}:${input.reportId}`);
        if (failMode === "timeout503") {
          // Simulate slow request still in flight while sibling window settles its fate.
          await new Promise<void>((resolve) => {
            slowGate.release = resolve;
          });
          throw new RequestError(503, "timeout after long wait");
        }
        throw new RequestError(422, "validation rejected");
      },
      probe: async () => null,
      createReportId: (() => {
        let n = 0;
        return () => `err_${seed}_${(n += 1).toString().padStart(4, "0")}`;
      })(),
    });

  // Seed one offline item via sibling A while offline.
  const offlineA = createClientErrorReporter({
    kv: { getItem: kv.getItem, setItem: kv.setItem },
    now: () => 1_700_000_000_000,
    platformOs: "windows",
    archName: "x86_64",
    osVersion: "10.0",
    submit: async () => {
      throw new RequestError(0, "offline");
    },
    probe: async () => null,
    createReportId: () => "err_seed_item_0001",
  });
  await offlineA.reportFailure(
    { source: "update", errorSummary: "inno rename access denied seed" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(readPersisted(kv.map).spool.length).toBe(1);

  // Sibling S starts a slow flush; sibling R concurrently rejects and removes it (422).
  const slowSibling = makeSibling("slow", "timeout503");
  const fastSibling = makeSibling("fast", "reject422");
  const slowPromise = slowSibling.flushPending();
  // Wait until slow request is actually in flight (releaseSlow assigned).
  for (let i = 0; i < 50 && slowGate.release === null; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  expect(slowGate.release !== null).toBe(true);
  await fastSibling.flushPending();
  expect(readPersisted(kv.map).spool.length).toBe(0);

  // Now slow request times out after the item was already rejected: must not resurrect it.
  slowGate.release?.();
  await slowPromise;
  expect(readPersisted(kv.map).spool.length).toBe(0);
  await fastSibling.flushPending();
  expect(attempts.length).toBe(2);
});
test("malformed persisted state degrades safely to bounded unique entries and default-enabled consent", async () => {
  // 1) Unparseable JSON string falls back to defaults and still reports cleanly.
  const broken = makeHarness();
  broken.kv.map.set(KEY, "{not-valid-json");
  await broken.reporter.reportFailure(
    { source: "update", errorSummary: "Update failed EPERM after corrupt local state" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  expect(broken.sent.length).toBe(1);
  expect(readPersisted(broken.kv.map).spool.length).toBe(0);

  // 2) Structurally dirty entries (bad shapes, duplicate reportIds, oversized list) sanitize to <=20 unique valid items.
  const dirty = makeHarness();
  const validItem = (n: number) => ({
    reportId: `err_seed_${String(n).padStart(4, "0")}`,
    dedupKey: `dk-${n}`,
    message: "Update failed",
    errorSummary: `EPERM os error 5 code ${n}`,
    clientLogs: "line",
    createdAt: Date.UTC(2026, 11, 29, 11, 0, 0),
  });
  const rawSpool: unknown[] = [];
  for (let i = 1; i <= 30; i += 1) rawSpool.push(validItem(i));
  rawSpool.push(validItem(1)); // duplicate reportId
  rawSpool.push({ reportId: "bad id with spaces", dedupKey: "x", message: "x" }); // invalid fields
  rawSpool.push(null);
  dirty.kv.map.set(
    KEY,
    JSON.stringify({
      enabled: "corrupt",
      spool: rawSpool,
      recent: { good: 1000, bad: "not-a-number" },
      lastFailed: { broken: true },
    }),
  );
  await dirty.reporter.reportFailure(
    { source: "update", errorSummary: "Another failure after dirty storage" },
    { appVersion: "0.1.9803", channel: "Stable" },
  );
  const after = readPersisted(dirty.kv.map);
  expect(after.spool.length).toBeLessThanOrEqual(ERROR_REPORT_SPOOL_MAX);
  expect(new Set(after.spool.map((s) => s.reportId)).size).toBe(after.spool.length);
  expect(after.lastFailed).toBeNull();
  for (const id of dirty.sent.map((s) => s.reportId)) {
    expect(typeof id).toBe("string");
  }
});

test("normalizes Windows 10/11 kernel build numbers and preserves non-Windows osVersion", async () => {
  const win10 = makeHarness({ platformOs: "windows", archName: "x86_64", osVersion: "10.0.19045" });
  await win10.reporter.reportFailure(
    { source: "update", errorSummary: "Windows 10 updater failed" },
    { appVersion: "0.1.10625", channel: "Canary" },
  );
  expect(win10.sent[0].clientContext?.osVersion).toBe("10");

  const win11Boundary = makeHarness({ platformOs: "windows", archName: "x86_64", osVersion: "10.0.22000" });
  await win11Boundary.reporter.reportFailure(
    { source: "update", errorSummary: "Windows 11 boundary updater failed" },
    { appVersion: "0.1.10625", channel: "Canary" },
  );
  expect(win11Boundary.sent[0].clientContext?.osVersion).toBe("11");

  const win11 = makeHarness({ platformOs: "windows", archName: "x86_64", osVersion: "10.0.26200" });
  await win11.reporter.reportFailure(
    { source: "update", errorSummary: "Windows 11 26200 updater failed" },
    { appVersion: "0.1.10625", channel: "Canary" },
  );
  expect(win11.sent[0].clientContext?.osVersion).toBe("11");

  const mac = makeHarness({ platformOs: "macos", archName: "aarch64", osVersion: "15.4" });
  await mac.reporter.reportFailure(
    { source: "update", errorSummary: "macOS updater failed" },
    { appVersion: "0.1.10625", channel: "Canary" },
  );
  expect(mac.sent[0].clientContext?.osVersion).toBe("15.4");
});
