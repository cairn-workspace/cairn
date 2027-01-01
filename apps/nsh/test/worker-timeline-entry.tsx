import { batch, mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { OarStreamRecord } from "../src/api/types";
import { TaskThreadTab } from "../src/features/tasks/TaskThreadTab";
import { setLocale } from "../src/i18n";
import { bootstrapData } from "../src/store/app-store/state";
import { emptyTaskThread, taskThreads } from "../src/store/app-store/task-threads";

const TODO = "t-long";
const SESSION = "oar-long";
const at = 1_798_700_000_000;

const record = (seq: number, kind: OarStreamRecord["kind"], payload: Record<string, unknown>): OarStreamRecord =>
  ({ v: 1, sessionId: SESSION, runEpoch: 1, globalSeq: seq, oarSeq: seq, at: at + seq * 1000, kind, payload }) as OarStreamRecord;

const stepRecord = (seq: number): OarStreamRecord =>
  record(seq, "tool", {
    stage: seq % 2 === 0 ? "started" : "ended",
    callId: `c${Math.floor(seq / 2)}`,
    name: "Bash",
    input: { command: `echo ${Math.floor(seq / 2)}` },
    ...(seq % 2 === 0 ? {} : { result: "ok", output: `out ${seq}` }),
  });

const LONG = [record(1, "user", { text: "go" }), ...Array.from({ length: 400 }, (_, i) => stepRecord(i + 2))];

setLocale("zh-CN");
batch(() => {
  bootstrapData.set({
    teamId: "team",
    projects: [],
    machines: [],
    chiefThreads: [],
    todos: [{ id: TODO, title: "Long", phase: "building", status: "building", projectId: null, oarSessionId: SESSION }],
  } as never);
  taskThreads.set({ [TODO]: { ...emptyTaskThread(TODO), sessionId: SESSION, records: LONG } });
});

const push = () =>
  taskThreads.update((all) => {
    const thread = all[TODO]!;
    return { ...all, [TODO]: { ...thread, records: [...thread.records, stepRecord(thread.records.length + 1)] } };
  });

const pushTwenty = () => {
  let left = 20;
  const timer = setInterval(() => {
    push();
    left -= 1;
    if (left === 0) clearInterval(timer);
  }, 50);
};

function Harness() {
  return (
    <View class="flex-1">
      <Button testID="push-records" onPress={pushTwenty} class="h-10 w-full">
        <Text>push</Text>
      </Button>
      <View class="min-h-0 flex-1 overflow-hidden">
        <TaskThreadTab todoId={TODO} active />
      </View>
    </View>
  );
}

mount(Harness);
