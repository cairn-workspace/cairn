import { expect, test } from "nsh/test";
import { buildRelayPairingLink } from "../../../packages/shared/src/protocol/e2ee-relay/relay-protocol";
import {
  formatAuthErrorMessage,
  parseDeepLink,
  parseOAuthCallbackEvent,
  parseRelayPairingDeepLink,
  routeDeepLink,
  type DeepLinkHandlers,
} from "../src/lib/deep-link";

test("parses valid todo deep links", () => {
  expect(parseDeepLink("cairn://todo/todo-9")).toEqual({
    ok: true,
    route: { kind: "todo", todoId: "todo-9" },
  });
  expect(parseDeepLink("CAIRN://todo/task_42.a-b")).toEqual({
    ok: true,
    route: { kind: "todo", todoId: "task_42.a-b" },
  });
  expect(parseDeepLink("cairn://todo?id=todo-77")).toEqual({
    ok: true,
    route: { kind: "todo", todoId: "todo-77" },
  });
  expect(parseDeepLink("cairn://todo/todo%2D88")).toEqual({
    ok: true,
    route: { kind: "todo", todoId: "todo-88" },
  });
});

test("parses valid chief and coordinator deep links", () => {
  expect(parseDeepLink("cairn://chief/coord-1")).toEqual({
    ok: true,
    route: { kind: "chief", chiefId: "coord-1" },
  });
  expect(parseDeepLink("cairn://coordinator/coord-2")).toEqual({
    ok: true,
    route: { kind: "chief", chiefId: "coord-2" },
  });
  expect(parseDeepLink("cairn://chief")).toEqual({
    ok: true,
    route: { kind: "chief", chiefId: null },
  });
  expect(parseDeepLink("cairn://coordinator?id=coord-3")).toEqual({
    ok: true,
    route: { kind: "chief", chiefId: "coord-3" },
  });
});

test("parses valid OAuth completion deep links", () => {
  expect(
    parseDeepLink("cairn://oauth/complete?status=connected&kind=mcp-connector&connector=conn-12"),
  ).toEqual({
    ok: true,
    route: {
      kind: "auth-done",
      authKind: "mcp-connector",
      connectorId: "conn-12",
    },
  });
  expect(
    parseDeepLink("cairn://oauth/complete?status=connected&kind=github-connection"),
  ).toEqual({
    ok: true,
    route: {
      kind: "auth-done",
      authKind: "github-connection",
      connectorId: null,
    },
  });
  expect(parseDeepLink("cairn://auth/done?kind=providers")).toEqual({
    ok: true,
    route: {
      kind: "auth-done",
      authKind: "providers",
      connectorId: null,
    },
  });
});

test("parses valid OAuth error deep links and surfaces reason", () => {
  const denied = parseDeepLink(
    "cairn://oauth/complete?status=error&kind=github-connection&reason=denied",
  );
  expect(denied).toEqual({
    ok: true,
    route: {
      kind: "auth-error",
      authKind: "github-connection",
      reason: "denied",
      message: formatAuthErrorMessage("github-connection", "denied", null),
    },
  });

  const stateErr = parseDeepLink(
    "cairn://oauth/complete?status=error&kind=mcp-connector&reason=state",
  );
  expect(stateErr.ok).toBe(true);
  if (stateErr.ok && stateErr.route.kind === "auth-error") {
    expect(stateErr.route.reason).toBe("state");
    expect(stateErr.route.message).toContain("MCP 服务");
    expect(stateErr.route.message).toContain("过期");
  }

  const exchangeErr = parseDeepLink(
    "cairn://auth/error?kind=providers&reason=exchange&detail=invalid_grant",
  );
  expect(exchangeErr.ok).toBe(true);
  if (exchangeErr.ok && exchangeErr.route.kind === "auth-error") {
    expect(exchangeErr.route.reason).toBe("exchange");
    expect(exchangeErr.route.message).toContain("invalid_grant");
  }
});

test("parses valid machine enrollment authorization deep links", () => {
  expect(parseDeepLink("cairn://machines/authorize?enroll=enr-42")).toEqual({
    ok: true,
    route: { kind: "machine-authorize", enrollId: "enr-42" },
  });
  expect(parseDeepLink("CAIRN://machines/authorize?enroll=enr_9.abc")).toEqual({
    ok: true,
    route: { kind: "machine-authorize", enrollId: "enr_9.abc" },
  });
});

test("parses valid cairn://pair deep links with optional relay endpoint", () => {
  expect(
    parseDeepLink(
      "cairn://pair?url=https%3A%2F%2Fdevbox.tailnet.ts.net&code=PAIR-1234&env=env_1&relay=wss%3A%2F%2Frelay.cairn.example%2Fv1",
    ),
  ).toEqual({
    ok: true,
    route: {
      kind: "pair",
      url: "https://devbox.tailnet.ts.net",
      code: "PAIR-1234",
      environmentId: "env_1",
      relayUrl: "wss://relay.cairn.example/v1",
    },
  });
  expect(parseDeepLink("cairn://pair?url=http%3A%2F%2F192.168.1.5%3A8787&code=C1&env=e1")).toEqual({
    ok: true,
    route: {
      kind: "pair",
      url: "http://192.168.1.5:8787",
      code: "C1",
      environmentId: "e1",
    },
  });
  expect(parseDeepLink("cairn://pair?url=javascript%3Aalert(1)&code=C1&env=e1").ok).toBe(false);
  expect(
    parseDeepLink("cairn://pair?url=https%3A%2F%2Fa.example&code=C1&env=e1&relay=http%3A%2F%2Fbad").ok,
  ).toBe(false);
});

test("rejects invalid, unexpected-scheme, and malicious URLs safely", () => {
  const rejected = [
    "",
    "   ",
    "https://example.com/todo/1",
    "http://localhost:3000/app/todo/1",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "cairn://",
    "cairn://unknown/foo",
    "cairn://todo",
    "cairn://todo/",
    "cairn://todo/../etc/passwd",
    "cairn://todo/a/b",
    "cairn://todo/%2e%2e",
    "cairn://todo/%ZZ",
    "cairn://todo/<script>",
    "cairn://user:pass@todo/t1",
    "cairn://todo:8080/t1",
    "cairn://chief/a/b",
    "cairn://machines",
    "cairn://machines/other?enroll=enr-1",
    "cairn://machines/authorize",
    "cairn://machines/authorize?enroll=",
    "cairn://machines/authorize?enroll=../evil",
    "cairn://machines/authorize/extra?enroll=enr-1",
    "cairn://oauth/complete?status=unknown&kind=providers",
    "cairn://oauth/complete?status=connected&kind=bogus",
    "cairn://oauth/complete?status=connected&kind=mcp-connector&connector=../evil",
    "cairn://oauth/error?status=connected&kind=providers",
    "cairn://todo/t1\r\nInjected: header",
    `cairn://todo/${"a".repeat(200)}`,
  ];

  for (const input of rejected) {
    const parsed = parseDeepLink(input);
    expect(parsed.ok).toBe(false);
  }
});

test("routes valid deep links to matching handlers and ignores invalid URLs", async () => {
  const calls: string[] = [];
  const handlers: DeepLinkHandlers = {
    onTodo: (todoId) => {
      calls.push(`todo:${todoId}`);
    },
    onChief: (chiefId) => {
      calls.push(`chief:${chiefId ?? "default"}`);
    },
    onMachineAuthorize: (enrollId) => {
      calls.push(`machine-authorize:${enrollId}`);
    },
    onAuthDone: (authKind, connectorId) => {
      calls.push(`auth-done:${authKind}:${connectorId ?? "none"}`);
    },
    onAuthError: (authKind, reason, message) => {
      calls.push(`auth-error:${authKind}:${reason}:${message.length > 0}`);
    },
    onRejected: (code) => {
      calls.push(`rejected:${code}`);
    },
  };

  expect(await routeDeepLink("cairn://todo/t1", handlers)).toBe(true);
  expect(await routeDeepLink("cairn://chief/coord-1", handlers)).toBe(true);
  expect(await routeDeepLink("cairn://machines/authorize?enroll=enr-7", handlers)).toBe(true);
  expect(
    await routeDeepLink(
      "cairn://oauth/complete?status=connected&kind=mcp-connector&connector=c9",
      handlers,
    ),
  ).toBe(true);
  expect(
    await routeDeepLink(
      "cairn://oauth/complete?status=error&kind=providers&reason=conflict",
      handlers,
    ),
  ).toBe(true);
  expect(await routeDeepLink("javascript:alert(1)", handlers)).toBe(false);

  expect(calls).toEqual([
    "todo:t1",
    "chief:coord-1",
    "machine-authorize:enr-7",
    "auth-done:mcp-connector:c9",
    "auth-error:providers:conflict:true",
    "rejected:invalid-scheme",
  ]);
});

test("parses realtime oauth_callback events into auth-done and auth-error routes", () => {
  expect(
    parseOAuthCallbackEvent({
      type: "oauth_callback",
      status: "connected",
      kind: "mcp-connector",
      connectorId: "conn-9",
    }),
  ).toEqual({
    kind: "auth-done",
    authKind: "mcp-connector",
    connectorId: "conn-9",
  });

  const errRoute = parseOAuthCallbackEvent({
    type: "oauth_callback",
    status: "error",
    kind: "github-connection",
    reason: "denied",
    detail: "access_denied: User cancelled",
  });
  expect(errRoute).toEqual({
    kind: "auth-error",
    authKind: "github-connection",
    reason: "denied",
    message:
      "GitHub 没有连接成功：授权被取消或拒绝（access_denied: User cancelled）",
  });

  expect(parseOAuthCallbackEvent({ type: "other", status: "connected" })).toBeNull();
  expect(parseOAuthCallbackEvent({ type: "oauth_callback", status: "bogus" })).toBeNull();
  expect(
    parseOAuthCallbackEvent({ type: "oauth_callback", status: "connected", kind: "unknown" }),
  ).toBeNull();
});

test("parses E2EE relay pairing deep links from POST /api/remote/pairing and rejects malformed ones", () => {
  const link = buildRelayPairingLink({
    relayUrl: "wss://relay.example.com/ws",
    roomId: "room-abc-123",
    responderPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    environmentId: "env-prod-1",
    code: "PAIR-9988",
  });
  expect(parseRelayPairingDeepLink(link)).toEqual({
    ok: true,
    payload: {
      relayUrl: "wss://relay.example.com/ws",
      roomId: "room-abc-123",
      responderPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      environmentId: "env-prod-1",
      code: "PAIR-9988",
    },
  });
  expect(parseRelayPairingDeepLink(link.replace("cairn://", "CAIRN://"))).toEqual({
    ok: true,
    payload: {
      relayUrl: "wss://relay.example.com/ws",
      roomId: "room-abc-123",
      responderPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      environmentId: "env-prod-1",
      code: "PAIR-9988",
    },
  });
  expect(parseRelayPairingDeepLink("cairn://pair?relay=wss://relay.example.com/ws&room=r1&env=e1&code=123")).toEqual({
    ok: false,
    code: "unsafe-url",
  });
  expect(parseRelayPairingDeepLink("cairn://pair/extra?relay=wss://relay.example.com/ws&room=r1&pub=AAAA&env=e1&code=123")).toEqual({
    ok: false,
    code: "unsupported-route",
  });
});
