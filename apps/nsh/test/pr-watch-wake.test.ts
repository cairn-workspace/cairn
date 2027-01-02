import { expect, test } from "nsh/test";
import { wakeStory } from "../src/lib/pr-watch-wake";

const HEAD = "Scheduled follow-up you set earlier:\n\n等待 PR #9404 合入 main 或出现 CI 失败。";

test("a wait that ended says which pull request moved and how", () => {
  expect(wakeStory(`${HEAD}\n\nFailed checks on acme/app#9404:\n- verify-core: failure on commit 21b8e9ca8b0b\n- lint: timed_out`)).toEqual({
    title: "PR #9404 的检查没通过",
    detail: "等待 PR #9404 合入 main 或出现 CI 失败。\n\n- verify-core\n- lint",
  });
  expect(wakeStory(`${HEAD}\n\nPR acme/app#9404 was merged.`)).toEqual({ title: "PR #9404 已合并", detail: "等待 PR #9404 合入 main 或出现 CI 失败。" });
  expect(wakeStory(`${HEAD}\n\nChecks passed on PR #9404:\n- CI checks: success on commit 21b8e9ca8b0b`).title).toBe("PR #9404 的检查通过了");
});

test("a merge outranks the checks that came with it", () => {
  const story = wakeStory(`${HEAD}\n\nPR acme/app#9404 was merged.\n\nChecks passed on acme/app#9404:\n- test: success`);
  expect(story.title).toBe("PR #9404 已合并");
  expect(story.detail).toContain("- test");
});

test("a follow-up at a set time keeps its name and loses only the words meant for the model", () => {
  expect(wakeStory("Scheduled follow-up you set earlier: 再看一次部署")).toEqual({ detail: "再看一次部署" });
  expect(wakeStory("请看 PR acme/app#1 was merged. 后面还有话")).toEqual({ detail: "请看 PR acme/app#1 was merged. 后面还有话" });
});
