import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const TAILSCALE_QUICK_CMD = "tailscale up";
const NAT_VPS_RELAY_CMD =
  "./infra/nat-relay/install-nat-relay.sh --host <vps-ip> --bind-port 20000 --public-port 20001";
const NAT_VPS_FRPC_WIN_CMD =
  '.\\infra\\nat-relay\\connect-home-windows.ps1 -ServerHost <vps-ip> -BindPort 20000 -PublicPort 20001 -TokenPath "$env:USERPROFILE\\.cairn\\frp\\frps-token.txt" -InstallTask';
const SSH_REVERSE_TUNNEL_CMD =
  "ssh -N -o ServerAliveInterval=30 -R 0.0.0.0:20001:127.0.0.1:8787 -p <ssh-port> user@<vps-ip>";
const RELAY_DEPLOY_CMD = "cd infra/workers/relay-worker && npx wrangler deploy";

const BASE_BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: {
    id: "u1",
    name: "Ada Lovelace",
    displayName: "Ada Lovelace",
  },
  projects: [
    { id: "p1", name: "网店", icon: "globe", color: null, githubRepo: "acme/shop", repoKind: "github", baseBranch: "main" },
    { id: "p3", name: "读书笔记", icon: "folder", color: null },
  ],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
};

async function openSettingsApp(
  extraNetwork: Record<string, unknown> = {},
  options: { colorScheme?: "light" | "dark" } = {},
) {
  const colorScheme = options.colorScheme ?? "light";
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme,
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      ...(colorScheme === "dark" ? { [STORAGE_KEYS.APPEARANCE]: "dark" } : {}),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BASE_BOOTSTRAP },
      "GET *api/teams/team-demo/projects*": { status: 200, body: BASE_BOOTSTRAP.projects },
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
      ...extraNetwork,
    },
  });
  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  return app;
}

test("settings sidebar omits the redundant account profile button while general keeps account info", async () => {
  const app = await openSettingsApp();
  await app.waitFor("settings-global-search");
  expect(app.shows("settings-account-detail")).toBe(false);
  await app.press("settings-nav-general");
  await app.waitFor("account-name");
  expect(app.shows("GitHub · octocat")).toBe(true);
});

test("projects settings exposes a plus button that opens the create project sheet", async () => {
  let projects: Record<string, unknown>[] = [...BASE_BOOTSTRAP.projects];
  const createdNames: string[] = [];
  const app = await openSettingsApp({
    "GET *api/bootstrap": () => ({ status: 200, body: { ...BASE_BOOTSTRAP, projects } }),
    "GET *api/teams/team-demo/projects*": () => ({ status: 200, body: projects }),
    "POST *api/teams/team-demo/projects": (req: { body: unknown }) => {
      const body = JSON.parse(String(req.body)) as { name: string };
      createdNames.push(body.name);
      const next = { id: "p2", name: body.name, icon: "folder", color: null };
      projects = [...projects, next];
      return { status: 201, body: next };
    },
  });
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  await app.waitFor("settings-project-row-p3");
  expect(app.shows("读书笔记")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("未关联代码仓库");
  await app.waitFor("projects-new");
  await app.press("projects-new");
  await app.waitFor("create-project-sheet");
  await app.type("project-name", "新项目");
  await app.keyboard.press("enter");
  await app.waitUntil(() => createdNames.length === 1);
  expect(createdNames).toEqual(["新项目"]);
  await app.waitFor("settings-project-row-p2");
});

test("settings global search matches devices keywords and keeps apps searchable", async () => {
  const app = await openSettingsApp();
  await app.waitFor("settings-global-search");
  const deviceQueries = [
    "browser",
    "browser mcp",
    "Browser MCP",
    "cua",
    "cua-driver",
    "权限",
    "设备",
    "手机",
    "模拟器",
    "iphone",
    "android",
  ];
  for (const query of deviceQueries) {
    await app.type("settings-global-search", query);
    expect(app.shows("settings-nav-machines")).toBe(true);
    await app.press("settings-global-search-clear");
  }
  for (const query of ["apps", "mcp"]) {
    await app.type("settings-global-search", query);
    expect(app.shows("settings-nav-apps")).toBe(true);
    await app.press("settings-global-search-clear");
  }
});

test("returning to apps settings within TTL reuses cache without refetching", async () => {
  let appsFetches = 0;
  const app = await openSettingsApp({
    "GET *api/teams/team-demo/mcp-connectors": () => {
      appsFetches += 1;
      return {
        status: 200,
        body: { connectors: [{ id: "conn-1", name: "GitHub", status: "connected" }] },
      };
    },
  });
  await app.press("settings-nav-apps");
  await app.waitUntil(() => appsFetches === 1);
  await app.waitFor("settings-apps-section");
  await app.press("settings-nav-general");
  await app.waitFor("check-update-btn");
  await app.press("settings-nav-apps");
  await app.waitFor("settings-apps-section");
  await app.wait(100);
  expect(appsFetches).toBe(1);
});

test("opening settings defaults to the General section without needing a click", async () => {
  const app = await openSettingsApp();
  await app.waitFor("check-update-btn");
  await app.waitFor("account-name");
  expect(app.shows("GitHub · octocat")).toBe(true);
});

test("remote settings explains server vs devices and switches all 4 paths with top segmented tabs", async () => {
  const app = await openSettingsApp({
    "GET *api/remote/routes": { status: 200, body: { routes: [{ label: "局域网", url: "http://192.0.2.10:8787" }] } },
    "GET *api/remote/devices": { status: 200, body: [] },
  });
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-remote");
  await app.waitFor("pairing-new");
  await app.waitFor("remote-access-subtitle");
  expect(app.texts().join(" ")).toContain("将客户端连接到当前 Cairn 服务器；添加远程执行机请前往「设备」。");
  expect(app.shows("copy-relay-deploy-cmd")).toBe(false);
  expect(app.shows("copy-remote-access-ai-prompt")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("Cloudflare Workers E2EE 中继");

  await app.press("pairing-new");
  await app.chooseMenuItem("远程接入方式…");
  await app.waitFor("relay-guide-sheet");
  await app.waitFor("remote-access-tab-tailscale");
  await app.waitFor("remote-access-tab-nat-vps");
  await app.waitFor("remote-access-tab-ssh");
  await app.waitFor("remote-access-tab-cloudflare");
  await app.waitFor("copy-remote-access-ai-prompt");
  await app.waitFor("open-relay-docs-btn");
  await app.waitFor("copy-tailscale-cmd");

  expect(app.shows("copy-nat-vps-cmd")).toBe(false);
  expect(app.shows("copy-nat-vps-win-cmd")).toBe(false);
  expect(app.shows("copy-ssh-tunnel-cmd")).toBe(false);
  expect(app.shows("copy-relay-deploy-cmd")).toBe(false);

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(200);
  await app.screenshot(`${shotDir}/remote-access-tailscale-light.png`).catch(() => undefined);

  let visible = app.texts().join(" ");
  expect(visible).toContain("Tailscale");
  expect(visible).toContain("国内中转");
  expect(visible).toContain("SSH 隧道");
  expect(visible).toContain("Cloudflare");
  expect(visible).toContain(TAILSCALE_QUICK_CMD);
  expect(visible).toContain("tailscale serve 8787");
  expect(visible).not.toContain(NAT_VPS_RELAY_CMD);
  expect(visible).not.toContain(SSH_REVERSE_TUNNEL_CMD);
  expect(visible).not.toContain(RELAY_DEPLOY_CMD);

  await app.press("copy-remote-access-ai-prompt");
  await app.waitFor("copy-remote-access-ai-prompt-done");
  let copied = app.clipboard() ?? "";
  expect(copied).toContain(TAILSCALE_QUICK_CMD);
  expect(copied).toContain("docs/remote-access-tunnels.md");
  expect(copied).toContain("CAIRN_REQUIRE_TOKEN=1");
  expect(copied).not.toContain(NAT_VPS_RELAY_CMD);
  expect(copied).not.toContain(SSH_REVERSE_TUNNEL_CMD);
  expect(copied).not.toContain(RELAY_DEPLOY_CMD);

  await app.press("remote-access-tab-nat-vps");
  await app.waitFor("copy-nat-vps-cmd");
  await app.waitFor("copy-nat-vps-win-cmd");
  expect(app.shows("copy-tailscale-cmd")).toBe(false);
  expect(app.shows("copy-ssh-tunnel-cmd")).toBe(false);
  expect(app.shows("copy-relay-deploy-cmd")).toBe(false);
  visible = app.texts().join(" ");
  expect(visible).toContain("./infra/nat-relay/install-nat-relay.sh");
  expect(visible).toContain("--host <vps-ip> --bind-port 20000 --public-port 20001");
  expect(visible).toContain(".\\infra\\nat-relay\\connect-home-windows.ps1");
  expect(visible).toContain('-TokenPath "$env:USERPROFILE\\.cairn\\frp\\frps-token.txt" -InstallTask');
  expect(visible).toContain("CAIRN_REQUIRE_TOKEN=1");
  expect(visible).not.toContain(TAILSCALE_QUICK_CMD);

  await app.press("copy-nat-vps-cmd");
  await app.waitUntil(() => (app.clipboard() ?? "") === NAT_VPS_RELAY_CMD);
  await app.press("copy-nat-vps-win-cmd");
  await app.waitUntil(() => (app.clipboard() ?? "") === NAT_VPS_FRPC_WIN_CMD);

  await app.wait(360);
  await app.screenshot(`${shotDir}/remote-access-nat-vps-light.png`).catch(() => undefined);

  await app.press("copy-remote-access-ai-prompt");
  await app.waitUntil(() => (app.clipboard() ?? "").includes(NAT_VPS_RELAY_CMD));
  copied = app.clipboard() ?? "";
  expect(copied).toContain(NAT_VPS_RELAY_CMD);
  expect(copied).toContain(NAT_VPS_FRPC_WIN_CMD);
  expect(copied).toContain("docs/deploy/nat-vps-relay.md");
  expect(copied).toContain("CAIRN_REQUIRE_TOKEN=1");
  expect(copied).not.toContain(RELAY_DEPLOY_CMD);

  await app.press("remote-access-tab-ssh");
  await app.waitFor("copy-ssh-tunnel-cmd");
  expect(app.shows("copy-tailscale-cmd")).toBe(false);
  expect(app.shows("copy-nat-vps-cmd")).toBe(false);
  expect(app.shows("copy-relay-deploy-cmd")).toBe(false);
  visible = app.texts().join(" ");
  expect(visible).toContain("ssh -N -o ServerAliveInterval=30");
  expect(visible).toContain("-R 0.0.0.0:20001:127.0.0.1:8787 -p <ssh-port> user@<vps-ip>");
  expect(visible).toContain("GatewayPorts");

  await app.press("copy-ssh-tunnel-cmd");
  await app.waitUntil(() => (app.clipboard() ?? "") === SSH_REVERSE_TUNNEL_CMD);

  await app.press("copy-remote-access-ai-prompt");
  await app.waitUntil(() => (app.clipboard() ?? "").includes(SSH_REVERSE_TUNNEL_CMD));
  copied = app.clipboard() ?? "";
  expect(copied).toContain(SSH_REVERSE_TUNNEL_CMD);
  expect(copied).toContain("GatewayPorts");
  expect(copied).toContain("docs/deploy/nat-vps-relay.md");
  expect(copied).toContain("CAIRN_REQUIRE_TOKEN=1");
  expect(copied).not.toContain(NAT_VPS_RELAY_CMD);

  await app.press("remote-access-tab-cloudflare");
  await app.waitFor("copy-relay-deploy-cmd");
  expect(app.shows("copy-tailscale-cmd")).toBe(false);
  expect(app.shows("copy-nat-vps-cmd")).toBe(false);
  expect(app.shows("copy-ssh-tunnel-cmd")).toBe(false);
  visible = app.texts().join(" ");
  expect(visible).toContain(RELAY_DEPLOY_CMD);
  expect(visible).toContain("端到端加密");

  await app.press("copy-remote-access-ai-prompt");
  await app.waitUntil(() => (app.clipboard() ?? "").includes(RELAY_DEPLOY_CMD));
  copied = app.clipboard() ?? "";
  expect(copied).toContain(RELAY_DEPLOY_CMD);
  expect(copied).toContain("docs/remote-access-tunnels.md");
  expect(copied).toContain("CAIRN_REQUIRE_TOKEN=1");
  expect(copied).not.toContain(SSH_REVERSE_TUNNEL_CMD);

  await app.press("relay-guide-sheet-close");
  await app.waitUntil(() => !app.shows("relay-guide-sheet"));
});

test("remote access sheet renders crisp dark mode tabs", async () => {
  const app = await openSettingsApp(
    {
      "GET *api/remote/routes": { status: 200, body: { routes: [{ label: "局域网", url: "http://192.0.2.10:8787" }] } },
      "GET *api/remote/devices": { status: 200, body: [] },
    },
    { colorScheme: "dark" },
  );
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-remote");
  await app.waitFor("pairing-new");
  await app.press("pairing-new");
  await app.chooseMenuItem("远程接入方式…");
  await app.waitFor("relay-guide-sheet");
  await app.waitFor("copy-tailscale-cmd");

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(200);
  await app.screenshot(`${shotDir}/remote-access-tailscale-dark.png`).catch(() => undefined);

  await app.press("remote-access-tab-nat-vps");
  await app.waitFor("copy-nat-vps-cmd");
  await app.waitFor("copy-nat-vps-win-cmd");
  await app.wait(360);
  await app.screenshot(`${shotDir}/remote-access-nat-vps-dark.png`).catch(() => undefined);
});

test("Advanced is one sidebar item whose page lists the lower-frequency pages", async () => {
  const app = await openSettingsApp();
  const inside = ["web-search", "im", "remote", "secrets", "voice", "automations", "tracing", "agent-tools", "git"];
  for (const id of ["general", "projects", "models", "machines", "apps", "skills", "usage", "advanced"]) {
    expect(app.shows(`settings-nav-${id}`)).toBe(true);
  }
  for (const id of inside) expect(app.shows(`settings-nav-${id}`)).toBe(false);
  await app.press("settings-nav-advanced");
  for (const id of inside) expect(app.shows(`settings-nav-${id}`)).toBe(true);
  await app.press("settings-nav-git");
  expect(app.shows("settings-nav-secrets")).toBe(false);
  expect(app.shows("settings-title-advanced")).toBe(true);
  await app.press("settings-history-back");
  expect(app.shows("settings-nav-git")).toBe(true);
  await app.press("settings-nav-git");
  await app.press("settings-title-advanced");
  expect(app.shows("settings-nav-git")).toBe(true);
  await app.type("settings-global-search", "git");
  expect(app.shows("settings-nav-git")).toBe(true);
  expect(app.shows("settings-nav-general")).toBe(false);
});
