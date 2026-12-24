import { expect, test } from "nsh/test";
import { buildDiscoverLanPath, normalizeDiscoveredLanHosts } from "../src/api/this-computer";

test("buildDiscoverLanPath serializes timeout, refresh, and excludeInstanceIds", () => {
  expect(buildDiscoverLanPath()).toBe("/host/discover-lan");
  expect(
    buildDiscoverLanPath({
      timeoutMs: 2500,
      refresh: true,
      excludeInstanceIds: ["self-1", "  ", "self-2"],
    }),
  ).toBe("/host/discover-lan?timeoutMs=2500&refresh=1&excludeInstanceId=self-1&excludeInstanceId=self-2");
});

test("normalizeDiscoveredLanHosts deduplicates by url/instanceId and drops malformed entries", () => {
  const hosts = normalizeDiscoveredLanHosts([
    {
      instanceId: "inst-1",
      hostName: "Mac Studio",
      address: "192.168.1.20",
      port: 8787,
      url: "http://192.168.1.20:8787/",
      version: "0.1.9160",
      source: "lan",
    },
    {
      instanceId: "inst-1-dup",
      hostName: "Mac Studio Duplicate",
      address: "192.168.1.20",
      port: 8787,
      url: "http://192.168.1.20:8787",
      version: "0.1.9160",
      source: "lan",
    },
    {
      instanceId: "",
      hostName: "Bad",
      address: "192.168.1.21",
      port: 8787,
      url: "",
      version: null,
      source: "lan",
    },
    {
      instanceId: "inst-2",
      hostName: "Mac mini",
      address: "192.168.1.25",
      port: 8787,
      url: "http://192.168.1.25:8787",
      version: null,
      source: "lan",
    },
  ]);
  expect(hosts.map((h) => [h.instanceId, h.url])).toEqual([
    ["inst-1", "http://192.168.1.20:8787"],
    ["inst-2", "http://192.168.1.25:8787"],
  ]);
});
