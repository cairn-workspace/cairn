import { expect, test } from "nsh/test";
import {
  chooseConversationModel,
  connectAndBootstrap,
  refreshBootstrapQuiet,
  selectedModelChoice,
  selectedModelLabel,
  selectView,
  signOutHost,
} from "../src/store/app-store";
import type { HostConfig } from "../src/api/types";

const HOST: HostConfig = {
  id: "h-model-refresh",
  name: "test",
  url: "https://cairn.test",
  token: "t",
  source: "paired",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
  try {
    await run();
  } finally {
    await signOutHost();
    globalThis.fetch = prevFetch;
  }
}

function makeBootstrap(opts: {
  openaiEnabled?: boolean;
  includeGpt5?: boolean;
  serverChoice?: { provider: string; modelId: string } | null;
} = {}) {
  const { openaiEnabled = true, includeGpt5 = true, serverChoice = null } = opts;
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
    todos: [],
    machines: [],
    chiefThreads: serverChoice ? [{ id: "coord-1", title: "Coordinator" }] : [],
    coordinatorChief: serverChoice
      ? { threadId: "coord-1", chief: { conversationModel: { choice: serverChoice } } }
      : null,
    providers: {
      providers: [
        {
          id: "prov-openai",
          providerId: "openai",
          label: "OpenAI",
          enabled: openaiEnabled,
          models: includeGpt5
            ? [
                { id: "gpt-5", name: "GPT-5" },
                { id: "gpt-5-mini", name: "GPT-5 Mini" },
              ]
            : [{ id: "gpt-5-mini", name: "GPT-5 Mini" }],
        },
        {
          id: "prov-anthropic",
          providerId: "anthropic",
          label: "Anthropic",
          enabled: true,
          models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
        },
      ],
    },
  };
}

test("preserves uncommitted composer model selection across Settings provider refresh when still valid", async () => {
  let boot = makeBootstrap({ openaiEnabled: true, includeGpt5: true });
  await withMockFetch(
    (url) => {
      if (url.endsWith("/api/bootstrap")) return jsonResponse(boot);
      if (url.includes("/api/oar/sessions")) return jsonResponse({ sessions: [] });
      return jsonResponse({});
    },
    async () => {
      selectView({ kind: "coordinator" });
      await connectAndBootstrap(HOST);
      expect(selectedModelChoice()).toBe(null);

      await chooseConversationModel("openai", "gpt-5", "GPT-5", null);
      expect(selectedModelChoice()?.provider).toBe("openai");
      expect(selectedModelChoice()?.modelId).toBe("gpt-5");
      expect(selectedModelLabel()).toBe("GPT-5");

      boot = makeBootstrap({ openaiEnabled: true, includeGpt5: true });
      await refreshBootstrapQuiet();
      expect(selectedModelChoice()?.provider).toBe("openai");
      expect(selectedModelChoice()?.modelId).toBe("gpt-5");
      expect(selectedModelLabel()).toBe("GPT-5");
    },
  );
});

test("clears uncommitted composer model selection when the model disappears or provider is disabled", async () => {
  let boot = makeBootstrap({ openaiEnabled: true, includeGpt5: true });
  await withMockFetch(
    (url) => {
      if (url.endsWith("/api/bootstrap")) return jsonResponse(boot);
      if (url.includes("/api/oar/sessions")) return jsonResponse({ sessions: [] });
      return jsonResponse({});
    },
    async () => {
      selectView({ kind: "coordinator" });
      await connectAndBootstrap(HOST);

      await chooseConversationModel("openai", "gpt-5", "GPT-5", null);
      expect(selectedModelChoice()?.modelId).toBe("gpt-5");

      boot = makeBootstrap({ openaiEnabled: true, includeGpt5: false });
      await refreshBootstrapQuiet();
      expect(selectedModelChoice()).toBe(null);
      expect(selectedModelLabel()).toBe("");

      await chooseConversationModel("openai", "gpt-5-mini", "GPT-5 Mini", null);
      expect(selectedModelChoice()?.modelId).toBe("gpt-5-mini");

      boot = makeBootstrap({ openaiEnabled: false, includeGpt5: false });
      await refreshBootstrapQuiet();
      expect(selectedModelChoice()).toBe(null);
    },
  );
});

test("adopts explicit server conversation model choice once saved on bootstrap", async () => {
  let boot = makeBootstrap({ openaiEnabled: true, includeGpt5: true });
  await withMockFetch(
    (url) => {
      if (url.endsWith("/api/bootstrap")) return jsonResponse(boot);
      if (url.includes("/api/oar/sessions")) return jsonResponse({ sessions: [] });
      return jsonResponse({});
    },
    async () => {
      selectView({ kind: "coordinator" });
      await connectAndBootstrap(HOST);

      await chooseConversationModel("openai", "gpt-5", "GPT-5", null);
      expect(selectedModelChoice()?.modelId).toBe("gpt-5");

      boot = makeBootstrap({
        openaiEnabled: true,
        includeGpt5: true,
        serverChoice: { provider: "anthropic", modelId: "claude-sonnet-4" },
      });
      await refreshBootstrapQuiet();
      expect(selectedModelChoice()?.provider).toBe("anthropic");
      expect(selectedModelChoice()?.modelId).toBe("claude-sonnet-4");
      expect(selectedModelLabel()).toBe("Claude Sonnet 4");
    },
  );
});
