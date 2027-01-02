import { spawn } from "process";
import { cleanup, effect, signal, View, WebView } from "nsh";
import type { OutputPreviewItem } from "../../api/types";
import { t } from "../../i18n";
import { defaultAppOpenCommand } from "../../lib/platform-guards";
import { showToast } from "../../lib/toast";
import { loadDocument } from "../../store/app-store";
import { Spinner } from "../../ui/loading";
import { MacButton } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";

export function DocumentPreviewPane(props: { item: OutputPreviewItem & { document: NonNullable<OutputPreviewItem["document"]> } }) {
  const path = signal<string | null>(null);
  const page = signal<string | null>(null);
  const state = signal<"loading" | "shown" | "failed">("loading");

  effect(() => {
    let live = true;
    cleanup(() => {
      live = false;
    });
    loadDocument(props.item, (local) => live && path.set(local)).then(
      (html) => {
        if (!live) return;
        page.set(html);
        if (html === null) state.set("failed");
      },
      () => live && state.set("failed"),
    );
  });

  const openInApp = () => {
    const command = path() === null ? null : defaultAppOpenCommand(path()!);
    if (command) spawn(command.command, command.args);
    else showToast(t("storePanels.openFileFailed"), { tone: "error" });
  };

  return (
    <View testID="document-preview-pane" class="flex-1 bg-background">
      <If when={state() !== "failed"}>
        <View testID="document-preview-bar" class="h-10 shrink-0 flex-row items-center justify-end border-b-[0.5px] border-border bg-panel px-2.5">
          <MacButton testID="document-preview-open" label={t("documentPreview.openInApp")} disabled={path() === null} onPress={openInApp} />
        </View>
        <View class="min-h-0 flex-1">
          <If when={page()}>
            {(html) => (
              <WebView
                testID="document-preview-page"
                html={html()}
                allowNavigation={[]}
                javaScriptEnabled={false}
                incognito
                zoomable
                onLoad={() => state.set("shown")}
                onError={() => state.set("failed")}
                class="flex-1"
              />
            )}
          </If>
          <If when={state() === "loading"}>
            <View class="absolute inset-0 items-center justify-center bg-panel">
              <Spinner size={18} />
            </View>
          </If>
        </View>
      </If>
      <If when={state() === "failed"}>
        <EmptyState
          title={t("documentPreview.cannotShow")}
          action={path() === null ? undefined : { label: t("documentPreview.openInApp"), onPress: openInApp }}
        />
      </If>
    </View>
  );
}
