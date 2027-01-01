import { expect, test } from "nsh/test";
import { open } from "./open-app";

const RECORDS = 20;
// 200 shown steps: updating each of them on every record costs several thousand operations.
const MAX_OPS_PER_RECORD = 600;

test("one new record in a long Worker conversation updates only the rows it changes", async () => {
  const app = await open("./worker-timeline-entry.tsx", { platform: "macos", width: 900, height: 820 });
  await app.waitFor("oar-work-group");
  await app.wait(400);
  const before = app.workCounts().ops;
  await app.press("push-records");
  await app.waitFor("text:运行命令 echo 210");
  const perRecord = (app.workCounts().ops - before) / RECORDS;
  console.log(`ops per record: ${Math.round(perRecord)}`);
  expect(perRecord).toBeLessThan(MAX_OPS_PER_RECORD);
});
