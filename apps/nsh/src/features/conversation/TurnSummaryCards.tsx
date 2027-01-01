import { createAnimatedValue, Easing, effect, reduceMotion, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../../i18n";
import { holdTraceScroll } from "../../lib/trace-scroll-hold";
import type { ChangedFileEntry } from "../../lib/turn-summary";
import { AppScroll } from "../../ui/app-scroll";
import { Appear } from "../../ui/appear";
import { CopyButton } from "../../ui/copy-button";
import { FoldChevron } from "../../ui/fold-chevron";
import { MEASURE, TABULAR_STYLE, TYPE } from "../../ui/typography-tokens";
import { traceText } from "./WorkTrace";

const ROW_LABEL = `${TYPE.trace} text-muted-foreground transition-colors duration-150 group-hover:text-foreground`;

function fileCounts(file: ChangedFileEntry) {
  return (
    <View class="flex-row items-center gap-1.5 shrink-0">
      <If when={file.additions > 0}>
        <Text class="font-mono text-[12px] text-status-running" style={TABULAR_STYLE}>
          {`+${file.additions}`}
        </Text>
      </If>
      <If when={file.deletions > 0}>
        <Text class="font-mono text-[12px] text-status-error" style={TABULAR_STYLE}>
          {`−${file.deletions}`}
        </Text>
      </If>
    </View>
  );
}

export function FilesChangedCard(props: { files: ChangedFileEntry[]; fresh?: boolean }) {
  const open = signal(false);
  const openDiffPath = signal<string | null>(null);
  const listOpacity = createAnimatedValue(0);
  const totalAdd = () => props.files.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = () => props.files.reduce((sum, f) => sum + f.deletions, 0);

  effect(() => {
    const isOpen = open();
    if (reduceMotion()) {
      listOpacity.set(isOpen ? 1 : 0);
      return;
    }
    void listOpacity.timing(isOpen ? 1 : 0, {
      duration: isOpen ? 200 : 150,
      delay: isOpen ? 30 : 0,
      easing: Easing.out(Easing.cubic),
    });
  });

  return (
    <If when={props.files.length > 0}>
      <Appear fresh={props.fresh ?? false}>
        <View testID="files-changed-card" class={`w-full ${MEASURE.workTrace}`}>
          <View class="-mx-2">
          <Collapsible
            class="w-full"
            open={open()}
            reveal
            content={
              <View
                testID="files-changed-list"
                style={{ opacity: listOpacity, borderCurve: "continuous" }}
                class="mt-1.5 mb-1 min-w-0 overflow-hidden rounded-[12px] border-[0.5px] border-hairline bg-card"
              >
                <Each of={props.files} key={(f) => f.path}>
                  {(file) => {
                    const hasDiff = () => file().diffLines.length > 0;
                    const diffOpen = () => openDiffPath() === file().path;
                    return (
                      <View class="w-full border-b-[0.5px] border-hairline/70 last:border-b-0">
                        <If when={hasDiff()}>
                          <Collapsible
                            class="w-full"
                            open={diffOpen()}
                            reveal
                            content={
                              <View
                                testID={`files-changed-diff-${file().name}`}
                                class="w-full border-t-[0.5px] border-hairline/70 bg-code-surface"
                              >
                                <AppScroll style={{ maxHeight: 240 }} contentClass="py-1.5">
                                  <Each
                                    of={file().diffLines}
                                    key={(line, i) => `${file().path}-${i}-${line}`}
                                  >
                                    {(line) => {
                                      const added = () => line().startsWith("+ ");
                                      const removed = () => line().startsWith("- ");
                                      return (
                                        <Text
                                          style={{ userSelect: "text" }}
                                          class={`px-3 py-[1px] font-mono text-[12px] leading-[18px] ${
                                            added()
                                              ? "bg-status-running/[0.09] text-status-running"
                                              : removed()
                                                ? "bg-status-error/[0.09] text-status-error"
                                                : "text-muted-foreground"
                                          }`}
                                        >
                                          {line()}
                                        </Text>
                                      );
                                    }}
                                  </Each>
                                </AppScroll>
                              </View>
                            }
                          >
                            <View
                              class={`group w-full flex-row items-center gap-1 pr-2 ${
                                diffOpen() ? "bg-foreground/[0.03]" : "hover:bg-foreground/[0.055]"
                              }`}
                            >
                              <Button
                                testID={`files-changed-row-${file().name}`}
                                accessibilityState={{ expanded: diffOpen() }}
                                onPress={() => {
                                  holdTraceScroll();
                                  openDiffPath.set(diffOpen() ? null : file().path);
                                }}
                                class="min-w-0 flex-1 flex-row items-center gap-2 pl-2 pr-1 py-2 active:bg-foreground/[0.14]"
                              >
                                <Text
                                  class="shrink-0 font-mono text-[12px] font-medium text-foreground/90"
                                  style={{ numberOfLines: 1 }}
                                >
                                  {file().name}
                                </Text>
                                <If when={Boolean(file().dir)}>
                                  <Text
                                    class="min-w-0 flex-1 font-mono text-[12px] text-muted-foreground/75"
                                    style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                                  >
                                    {file().dir}
                                  </Text>
                                </If>
                                <If when={!file().dir}>
                                  <View class="flex-1" />
                                </If>
                                <View class="flex-row items-center gap-2 shrink-0">
                                  {fileCounts(file())}
                                  <View
                                    testID={`files-changed-row-chevron-${file().name}`}
                                    class={`transition-opacity duration-150 ${
                                      diffOpen()
                                        ? "opacity-100"
                                        : "opacity-60 group-hover:opacity-100 group-focus-visible:opacity-100"
                                    }`}
                                  >
                                    <FoldChevron open={diffOpen()} ms={150} />
                                  </View>
                                </View>
                              </Button>
                              <CopyButton
                                testID={`files-changed-copy-${file().name}`}
                                text={() => file().diffLines.join("\n")}
                                label={t("convParts.copy")}
                                copiedLabel={t("convParts.copied")}
                                class={
                                  diffOpen()
                                    ? "opacity-100"
                                    : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                                }
                              />
                            </View>
                          </Collapsible>
                        </If>
                        <If when={!hasDiff()}>
                          <View
                            testID={`files-changed-row-${file().name}`}
                            class="w-full flex-row items-center gap-2 px-2 py-2"
                          >
                            <Text
                              class="shrink-0 font-mono text-[12px] font-medium text-foreground/90"
                              style={{ numberOfLines: 1 }}
                            >
                              {file().name}
                            </Text>
                            <If when={Boolean(file().dir)}>
                              <Text
                                class="min-w-0 flex-1 font-mono text-[12px] text-muted-foreground/75"
                                style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                              >
                                {file().dir}
                              </Text>
                            </If>
                            <If when={!file().dir}>
                              <View class="flex-1" />
                            </If>
                            {fileCounts(file())}
                          </View>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            }
          >
            <Button
              testID="files-changed-trigger"
              accessibilityState={{ expanded: open() }}
              onPress={() => {
                holdTraceScroll();
                open.update((v) => !v);
              }}
              style={{ borderCurve: "continuous" }}
              class="group self-start max-w-full flex-row items-center gap-2 rounded-[8px] px-2 py-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
            >
              <Text class={ROW_LABEL}>{traceText().filesChanged(props.files.length)}</Text>
              <View class="flex-row items-center gap-1.5 shrink-0">
                <If when={totalAdd() > 0}>
                  <Text class="font-mono text-[12px] text-status-running" style={TABULAR_STYLE}>
                    {`+${totalAdd()}`}
                  </Text>
                </If>
                <If when={totalDel() > 0}>
                  <Text class="font-mono text-[12px] text-status-error" style={TABULAR_STYLE}>
                    {`−${totalDel()}`}
                  </Text>
                </If>
              </View>
              <View
                testID="files-changed-chevron"
                class={`-ml-0.5 transition-opacity duration-150 ${
                  open()
                    ? "opacity-100"
                    : "opacity-65 group-hover:opacity-100 group-focus-visible:opacity-100"
                }`}
              >
                <FoldChevron open={open()} ms={150} />
              </View>
            </Button>
          </Collapsible>
          </View>
        </View>
      </Appear>
    </If>
  );
}
