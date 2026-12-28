import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { bootServer } from "../test/helpers";
import { openDb } from "../src/db/client";
import { feedbackReport } from "../src/db/schema/feedback";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const outDir = join(repoRoot, "apps/nsh/dist/feedback-live-qa");
mkdirSync(outDir, { recursive: true });

const TOKEN = "qa-live-owner-token-7b3c9d2e8a4f";
const BEARER_SECRET = "qa_super_secret_bearer_abcdef1234567890";
const ENV_SECRET = "qa_env_secret_token_9988776655443322";

const fakeLocalAppData = join(outDir, "fake-localappdata");
const nativeLogDir = join(fakeLocalAppData, "doubao_cli", "logs", "native");
mkdirSync(nativeLogDir, { recursive: true });
writeFileSync(
  join(nativeLogDir, "doubao-mcp.log"),
  [
    "2026-12-28T10:00:01Z INFO starting doubao MCP helper on win32 x64",
    `2026-12-28T10:00:02Z DEBUG Authorization: Bearer ${BEARER_SECRET}`,
    `2026-12-28T10:00:03Z DEBUG token=${ENV_SECRET} pid=4412`,
    "2026-12-28T10:00:04Z ERROR HELPER_UNAVAILABLE helper process exited with code 1 (Windows MCP launch failure simulated log line)",
    "",
  ].join("\n"),
);
process.env.LOCALAPPDATA = fakeLocalAppData;

const homeDir = join(outDir, "server-home");
const dataDir = join(outDir, "server-data");
mkdirSync(join(dataDir, "logs"), { recursive: true });
writeFileSync(
  join(dataDir, "logs", "cairn-server.log"),
  "2026-12-28T10:00:00Z INFO isolated QA server boot complete\n",
);

interface ReceivedItem {
  reportId: string;
  message: string;
  hasLogs: boolean;
  logsSample: string;
  bodyLength: number;
  at: number;
}

const received: ReceivedItem[] = [];
const flakyCounts = new Map<string, number>();

function persistReceived() {
  writeFileSync(join(outDir, "relay-received.json"), JSON.stringify(received, null, 2));
}

function json(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const relayServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/__qa/state") {
      const rows = db
        .select()
        .from(feedbackReport)
        .all()
        .map((r) => ({
          reportId: r.id,
          fingerprint: r.fingerprint,
          status: r.status,
          issueUrl: r.issueUrl,
          issueNumber: r.issueNumber,
          attempts: r.attempts,
          lastError: r.lastError,
        }));
      const allBodies = received.map((r) => JSON.stringify(r)).join("\n");
      return json(res, 200, {
        ok: true,
        rows,
        received,
        checks: {
          secretBearerLeaked: allBodies.includes(BEARER_SECRET),
          secretEnvLeaked: allBodies.includes(ENV_SECRET),
          logsCollected: received.some((r) => r.hasLogs && r.logsSample.includes("HELPER_UNAVAILABLE")),
        },
      });
    }
    if (req.method === "POST" && url.pathname === "/submit") {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      const reportId = String(body.reportId ?? "");
      const message = String(body.message ?? "");
      const logs = typeof body.logs === "string" ? body.logs : "";
      received.push({
        reportId,
        message,
        hasLogs: logs.length > 0,
        logsSample: logs.slice(0, 1200),
        bodyLength: raw.length,
        at: Date.now(),
      });
      persistReceived();

      if (message.includes("FLAKY")) {
        const n = (flakyCounts.get(reportId) ?? 0) + 1;
        flakyCounts.set(reportId, n);
        if (n === 1) {
          await new Promise((r) => setTimeout(r, 250));
          return json(res, 413, { error: "payload too large (simulated QA 413 on first attempt)" });
        }
        await new Promise((r) => setTimeout(r, 3600));
        return json(res, 201, {
          id: "cairn-workspace/cairn#4322",
          issueUrl: "https://github.com/cairn-workspace/cairn/issues/4322",
          issueNumber: 4322,
        });
      }
      if (message.includes("SLOW")) {
        await new Promise((r) => setTimeout(r, 3800));
        return json(res, 201, {
          id: "cairn-workspace/cairn#4321",
          issueUrl: "https://github.com/cairn-workspace/cairn/issues/4321",
          issueNumber: 4321,
        });
      }
      return json(res, 201, {
        id: "cairn-workspace/cairn#4399",
        issueUrl: "https://github.com/cairn-workspace/cairn/issues/4399",
        issueNumber: 4399,
      });
    }
    json(res, 404, { error: "not found" });
  } catch (err) {
    json(res, 500, { error: String(err) });
  }
});

const relayUrl: string = await new Promise((resolveListen) => {
  relayServer.listen(0, "127.0.0.1", () => {
    const addr = relayServer.address();
    if (!addr || typeof addr === "string") throw new Error("relay listen failed");
    resolveListen(`http://127.0.0.1:${addr.port}`);
  });
});

const db = openDb(join(outDir, "server.db"));
const s = bootServer({
  db,
  authToken: TOKEN,
  feedbackEndpoint: `${relayUrl}/submit`,
  feedbackSyncTimeoutMs: 8000,
  homeDir,
  dataDir,
});

serve({ fetch: s.app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
  const baseUrl = `http://127.0.0.1:${info.port}`;
  writeFileSync(join(outDir, "ready.json"), JSON.stringify({ baseUrl, token: TOKEN, outDir, relayUrl }, null, 2));
  console.log(`QA_LIVE_SERVER_READY baseUrl=${baseUrl} relay=${relayUrl}`);
});
