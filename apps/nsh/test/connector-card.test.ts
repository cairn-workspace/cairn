import { expect, test } from "nsh/test";
import { resolveDirectoryConnector } from "../../../packages/shared/src/protocol/connector-request";
import { connectorCardOf, isCardMessage } from "../src/lib/code-card";

test("connectorCardOf parses waiting, connected, and declined cards and marks them as card messages", () => {
  const waiting = {
    kind: "request_connector",
    requestId: "connector-1",
    status: "waiting",
    slug: "linear",
    name: "Linear",
    description: "Read Linear issues for the release checklist",
    logoUrl: "https://www.google.com/s2/favicons?domain=linear.app&sz=64",
    askedFor: ["msg-1"],
  };
  expect(connectorCardOf(waiting)?.name).toBe("Linear");
  expect(connectorCardOf(JSON.stringify(waiting))?.status).toBe("waiting");
  expect(isCardMessage(waiting)).toBe(true);

  const connected = {
    ...waiting,
    status: "connected",
    connected: { connectorId: "conn-linear", label: "Linear" },
    settledAt: 1700000000000,
  };
  expect(connectorCardOf(connected)?.connected?.label).toBe("Linear");
  expect(isCardMessage(connected)).toBe(true);

  const declined = { ...waiting, status: "declined", settledAt: 1700000000001 };
  expect(connectorCardOf(declined)?.status).toBe("declined");

  expect(connectorCardOf("plain assistant text")).toBeNull();
  expect(isCardMessage("plain assistant text")).toBe(false);
});

test("resolveDirectoryConnector normalizes catalog and directory app names", () => {
  expect(resolveDirectoryConnector("Linear")).toMatchObject({ slug: "linear", name: "Linear" });
  expect(resolveDirectoryConnector("github")).toMatchObject({ slug: "github", name: "GitHub" });
  expect(resolveDirectoryConnector("Custom Tool")).toMatchObject({ slug: "custom-tool", name: "Custom Tool" });
});
