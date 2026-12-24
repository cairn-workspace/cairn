import { expect, test } from "nsh/test";
import {
  buildBranchPickerOptions,
  filterBranchPickerOptions,
  formatBaseBranchTriggerLabel,
  nextBaseBranchPatchValue,
} from "../src/lib/project-branches";

test("builds deduplicated options with default branch first", () => {
  const options = buildBranchPickerOptions(
    {
      defaultBranch: "main",
      branches: [
        { name: "main", isDefault: true },
        { name: "develop", isDefault: false },
        { name: "release/v2", isDefault: false },
        { name: "develop", isDefault: false },
      ],
    },
    null,
  );
  expect(options).toEqual([
    { value: "", label: "main（默认）", isDefault: true, isCurrent: true },
    { value: "develop", label: "develop", isDefault: false, isCurrent: false },
    { value: "release/v2", label: "release/v2", isDefault: false, isCurrent: false },
  ]);
});

test("treats current baseBranch equal to defaultBranch as default option", () => {
  const options = buildBranchPickerOptions(
    {
      defaultBranch: "main",
      branches: [
        { name: "main", isDefault: true },
        { name: "develop", isDefault: false },
      ],
    },
    "main",
  );
  expect(options[0]?.isCurrent).toBe(true);
  expect(options[1]?.isCurrent).toBe(false);
});

test("preserves a configured baseBranch that is absent from fetched branches", () => {
  const options = buildBranchPickerOptions(
    {
      defaultBranch: "main",
      branches: [{ name: "main", isDefault: true }],
    },
    "legacy/hotfix",
  );
  expect(options).toEqual([
    { value: "", label: "main（默认）", isDefault: true, isCurrent: false },
    { value: "legacy/hotfix", label: "legacy/hotfix", isDefault: false, isCurrent: true },
  ]);
});

test("filters branch options case-insensitively and trims whitespace", () => {
  const options = buildBranchPickerOptions(
    {
      defaultBranch: "main",
      branches: [
        { name: "main", isDefault: true },
        { name: "develop", isDefault: false },
        { name: "release/v2", isDefault: false },
        { name: "feat/auth", isDefault: false },
      ],
    },
    "develop",
  );
  expect(filterBranchPickerOptions(options, "  RELEASE ").map((o) => o.value)).toEqual(["release/v2"]);
  expect(filterBranchPickerOptions(options, "").length).toBe(4);
  expect(filterBranchPickerOptions(options, "nonexistent")).toEqual([]);
});

test("formats trigger label and patch payload value", () => {
  expect(formatBaseBranchTriggerLabel(null, "main")).toBe("main（默认）");
  expect(formatBaseBranchTriggerLabel("main", "main")).toBe("main（默认）");
  expect(formatBaseBranchTriggerLabel("release/v2", "main")).toBe("release/v2");
  expect(formatBaseBranchTriggerLabel(null, null)).toBe("默认分支");
  expect(nextBaseBranchPatchValue("")).toBeNull();
  expect(nextBaseBranchPatchValue("  ")).toBeNull();
  expect(nextBaseBranchPatchValue(" release/v2 ")).toBe("release/v2");
});
