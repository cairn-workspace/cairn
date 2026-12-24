import { signal, Text } from "nsh";
import { changeSpeechModel } from "../api/http";
import type { SpeechModelState } from "../api/types";
import { hostConfig, showToast } from "../store/app-store";
import { MacButton } from "../ui/primitives";

export function ModelDownload(props: {
  machineId: string;
  model: Pick<SpeechModelState, "id" | "state" | "progress">;
  onInstall: () => void;
}) {
  const asking = signal(false);
  const change = async (method: "POST" | "DELETE") => {
    const host = hostConfig();
    if (!host || asking()) return;
    asking.set(true);
    if (method === "POST") props.onInstall();
    await changeSpeechModel(host, props.machineId, props.model.id, method)
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : "没有成功，请重试", { tone: "warn" }))
      .finally(() => asking.set(false));
  };
  const state = () => props.model.state;
  return (
    <>
      <If when={state() === "absent" || state() === "failed"}>
        <MacButton
          testID={`voice-model-install-${props.model.id}`}
          label={state() === "failed" ? "重试" : "下载"}
          busy={asking()}
          onPress={() => void change("POST")}
        />
      </If>
      <If when={state() === "downloading"}>
        <Text testID={`voice-model-progress-${props.model.id}`} class="text-body tabular-nums text-muted-foreground">
          {`${Math.round((props.model.progress ?? 0) * 100)}%`}
        </Text>
        <MacButton label="取消" busy={asking()} onPress={() => void change("DELETE")} />
      </If>
      <If when={state() === "ready"}>
        <MacButton
          testID={`voice-model-remove-${props.model.id}`}
          label="删除"
          busy={asking()}
          onPress={() => void change("DELETE")}
        />
      </If>
    </>
  );
}
