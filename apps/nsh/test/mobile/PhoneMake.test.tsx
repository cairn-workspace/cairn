import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";

test("Make artifact center omits promo hero, filters categories, and opens preview", async () => {
  const makeNetwork = {
    ...NETWORK,
    "GET *api/threads/*/design": {
      status: 200,
      body: {
        pages: [
          { fileName: "Cairn on Terminal-Bench 4.1.html", kind: "page", current: { id: "art-page-1", attachmentId: "page-1", seq: 2 } },
          { fileName: "reframe-SKILL.md", kind: "page", current: { id: "art-doc-1", attachmentId: "doc-1", seq: 1 } },
          { fileName: "sharpen.skill", kind: "page", current: { id: "art-code-1", attachmentId: "code-1", seq: 1 } },
          { fileName: "deploy-worker.ts", kind: "page", current: { id: "art-code-2", attachmentId: "code-2", seq: 1 } },
        ],
      },
    },
  };
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: SIGNED_IN,
    network: makeNetwork,
  });
  await app.waitFor("phone-tab-tabs");
  await app.press("phone-tab-tabs");
  await app.waitFor("nav-make");
  await app.press("nav-make");
  await app.waitFor("phone-make");
  expect(app.count("phone-make-hero")).toBe(0);
  expect(app.count("phone-make-hero-dismiss")).toBe(0);
  await app.waitFor("phone-make-featured-art-page-1");
  await app.waitFor("phone-make-row-art-doc-1");
  await app.waitFor("phone-make-row-art-code-1");

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/phone-make-dark.png").catch(() => {});

  await app.press("phone-make-filter-code");
  await app.waitUntil(() => app.count("phone-make-row-art-doc-1") === 0);
  expect(app.count("phone-make-featured-art-code-1")).toBe(1);
  expect(app.count("phone-make-row-art-code-2")).toBe(1);

  await app.press("phone-make-filter-docs");
  await app.waitFor("phone-make-featured-art-doc-1");
  expect(app.count("phone-make-featured-art-code-1")).toBe(0);

  await app.press("phone-make-filter-all");
  await app.waitFor("phone-make-featured-art-page-1");

  await app.press("phone-make-more-art-page-1");
  await app.waitFor("phone-menu");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/phone-make-menu-dark.png").catch(() => {});
  expect(app.count("text:分享")).toBe(1);
  expect(app.count("text:复制链接")).toBe(1);
  expect(app.count("text:用默认应用打开")).toBe(0);
  await app.press("text:预览");
  await app.waitFor("right-panel");
  await app.waitUntil(() => app.count("phone-menu") === 0);
  await app.press("phone-back");
  await app.waitUntil(() => app.count("right-panel") === 0);

  await app.press("phone-make-menu");
  await app.waitUntil(() => app.count("phone-make") === 0);
  await app.waitFor("phone-home");

  await app.press("nav-make");
  await app.waitFor("phone-make");
  expect(app.count("phone-make-hero")).toBe(0);
});
