import { expect, test } from "nsh/test";
import { t } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const LOCAL_SERVER = "http://127.0.0.1:8787";
const OWNER_TOKEN = "a".repeat(64);
const TAILSCALE_URL = "https://owner-macbook.tail-demo.ts.net";
const CONSENT_URL = "https://login.tailscale.com/a/check-9368";

function baseStorage() {
  return {
    [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
    [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    [STORAGE_KEYS.HOST]: JSON.stringify({
      id: "local-embedded",
      name: "This computer",
      url: LOCAL_SERVER,
      token: OWNER_TOKEN,
      source: "manual",
    }),
  };
}

test("Tailscale one-click connect shows busy state, auto-opens approval, finishes online, and retries after failure", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  let peer1Stage: "idle" | "connecting" | "consent" | "online" = "idle";
  let peer2Stage: "idle" | "connecting" | "failed" | "retrying" = "idle";
  let peer1PollsAfterStart = 0;
  let peer2Starts = 0;
  let bootstrapFetches = 0;

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: baseStorage(),
    network: {
      "GET *api/bootstrap": () => {
        bootstrapFetches += 1;
        const machines = [
          { id: "m-local", name: "Owner MacBook", hostname: "owner-macbook.local", kind: "local", online: true },
        ];
        if (peer1Stage === "online") {
          machines.push({
            id: "m-linux-1",
            name: "linux-dev-box",
            hostname: "linux-dev-box.tail-demo.ts.net",
            kind: "remote",
            online: true,
          });
        }
        return {
          status: 200,
          body: {
            teamId: "team-demo",
            githubLogin: "octocat",
            user: { id: "u1", name: "Ian", displayName: "Ian" },
            projects: [{ id: "p1", name: "Cairn", icon: "folder", color: null }],
            chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
            todos: [],
            machines,
          },
        };
      },
      "GET *api/teams/team-demo/projects*": {
        status: 200,
        body: [{ id: "p1", name: "Cairn", icon: "folder", color: null }],
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/teams/team-demo/apps": { status: 200, body: { connectors: [] } },
      "GET *api/remote/tailscale": { status: 200, body: { state: "ready", url: TAILSCALE_URL } },
      "GET *api/remote/routes": {
        status: 200,
        body: {
          environmentId: "env-local-1",
          routes: [{ kind: "tailnet", url: TAILSCALE_URL }],
        },
      },
      "GET *api/remote/devices": { status: 200, body: [] },
      "GET *api/remote/lan/hosts": { status: 200, body: { hosts: [] } },
      "GET *api/server/lan-hosts": { status: 200, body: { hosts: [] } },
      "GET *api/auth/me": { status: 200, body: { user: { id: "u1", name: "Ian" } } },
      "POST *api/remote/tailnet/jobs": (req: { body?: string | null }) => {
        const parsed = req.body ? (JSON.parse(req.body) as { peerId?: string }) : {};
        if (parsed.peerId === "peer-1") {
          peer1Stage = "connecting";
          peer1PollsAfterStart = 0;
          return {
            status: 201,
            body: {
              id: "job-1",
              peerId: "peer-1",
              status: "enrolling",
              step: "connecting",
              message: null,
              consentUrl: null,
            },
          };
        }
        peer2Starts += 1;
        peer2Stage = peer2Starts === 1 ? "connecting" : "retrying";
        return {
          status: 201,
          body: {
            id: `job-2-${peer2Starts}`,
            peerId: "peer-2",
            status: "enrolling",
            step: "connecting",
            message: null,
            consentUrl: null,
          },
        };
      },
      "GET *api/remote/tailnet/peers": () => {
        if (peer1Stage === "connecting") {
          peer1PollsAfterStart += 1;
          if (peer1PollsAfterStart >= 2) peer1Stage = "consent";
        } else if (peer1Stage === "consent") {
          peer1PollsAfterStart += 1;
          if (peer1PollsAfterStart >= 3) peer1Stage = "online";
        }
        if (peer2Stage === "connecting") {
          peer2Stage = "failed";
        }

        const jobs: Array<Record<string, unknown>> = [];
        if (peer1Stage === "connecting") {
          jobs.push({
            id: "job-1",
            peerId: "peer-1",
            status: "enrolling",
            step: "connecting",
            message: null,
            consentUrl: null,
          });
        } else if (peer1Stage === "consent") {
          jobs.push({
            id: "job-1",
            peerId: "peer-1",
            status: "enrolling",
            step: "check-mode",
            message: "Approve SSH in Tailscale",
            consentUrl: CONSENT_URL,
          });
        } else if (peer1Stage === "online") {
          jobs.push({
            id: "job-1",
            peerId: "peer-1",
            status: "online",
            step: "online",
            message: null,
            consentUrl: null,
          });
        }

        if (peer2Stage === "failed") {
          jobs.push({
            id: "job-2-1",
            peerId: "peer-2",
            status: "failed",
            step: "failed",
            message: "Tailscale SSH check was not approved in time.",
            consentUrl: null,
          });
        } else if (peer2Stage === "retrying") {
          jobs.push({
            id: "job-2-2",
            peerId: "peer-2",
            status: "enrolling",
            step: "connecting",
            message: null,
            consentUrl: null,
          });
        }

        return {
          status: 200,
          body: {
            state: "ready",
            peers: [
              {
                id: "peer-1",
                name: "linux-dev-box",
                os: "linux",
                address: "100.64.0.10",
                readiness: "ready",
                enrolledMachineId: peer1Stage === "online" ? "m-linux-1" : null,
              },
              {
                id: "peer-2",
                name: "build-mini",
                os: "macos",
                address: "100.64.0.11",
                readiness: "ready",
                enrolledMachineId: null,
              },
            ],
            jobs,
          },
        };
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-machines");
  await app.waitFor("machines-add-btn");
  await app.press("machines-add-btn");
  await app.waitFor("tailnet-add-peer-1");

  const bootstrapBefore = bootstrapFetches;
  await app.press("tailnet-add-peer-1");
  await app.waitUntil(() => app.texts().some((line) => line.includes(t("machinesSec.tailnetConnecting"))), {
    timeout: 4000,
  });
  await app.screenshot(`${shotDir}/01-tailnet-connecting.png`).catch(() => undefined);

  await app.waitFor("tailnet-consent-peer-1", { timeout: 6000 });
  await app.waitUntil(
    () => app.texts().some((line) => line.includes(t("machinesSec.tailnetAwaitingApproval"))),
    { timeout: 4000 },
  );
  await app.screenshot(`${shotDir}/02-tailnet-awaiting-approval.png`).catch(() => undefined);

  await app.waitUntil(() => app.texts().some((line) => line.includes(t("machinesSec.connectedBadge"))), {
    timeout: 6000,
  });
  expect(app.shows("tailnet-add-peer-1")).toBe(false);
  expect(app.shows("tailnet-consent-peer-1")).toBe(false);
  expect(bootstrapFetches).toBeGreaterThan(bootstrapBefore);
  await app.screenshot(`${shotDir}/03-tailnet-connected.png`).catch(() => undefined);

  await app.press("tailnet-add-peer-2");
  await app.waitFor("tailnet-error-peer-2", { timeout: 6000 });
  await app.waitUntil(
    () => app.texts().some((line) => line.includes("Tailscale SSH check was not approved in time.")),
    { timeout: 4000 },
  );
  await app.screenshot(`${shotDir}/04-tailnet-failed-retry.png`).catch(() => undefined);

  await app.press("tailnet-add-peer-2");
  await app.waitUntil(() => app.texts().some((line) => line.includes(t("machinesSec.tailnetConnecting"))), {
    timeout: 4000,
  });
  expect(peer2Starts).toBe(2);
});
