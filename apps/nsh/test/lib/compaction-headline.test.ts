import { expect, test } from "nsh/test";
import { COMPACTION_ROW_KIND } from "../../../../packages/shared/src/protocol/message";
import { setLocale } from "../../src/i18n";
import { compactionHeadline, extractCompactionNotice } from "../../src/lib/format";

test("extractCompactionNotice preserves reason and compactionHeadline distinguishes model_change", () => {
  const modelChange = extractCompactionNotice(
    JSON.stringify({
      kind: COMPACTION_ROW_KIND,
      firstKept: "s1:epoch-1",
      entries: 1,
      boundaryAt: null,
      reason: "model_change",
    }),
  );
  const overflow = extractCompactionNotice(
    JSON.stringify({
      kind: COMPACTION_ROW_KIND,
      firstKept: "s1:epoch-2",
      entries: 12,
      boundaryAt: 1_700_000_000_000,
    }),
  );

  expect(modelChange?.reason).toBe("model_change");
  expect(overflow?.reason).toBeUndefined();

  setLocale("zh-CN");
  expect(compactionHeadline(modelChange ?? undefined)).toBe("已切换模型 · 上下文已衔接");
  expect(compactionHeadline(overflow ?? undefined)).toBe("上下文已压缩");

  setLocale("en-US");
  expect(compactionHeadline(modelChange ?? undefined)).toBe("Switched model · context carried over");
  expect(compactionHeadline(overflow ?? undefined)).toBe("Context compacted");
});
