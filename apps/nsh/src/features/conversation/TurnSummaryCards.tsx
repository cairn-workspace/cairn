import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { traceText } from "../../components/WorkTrace";
import type { ChangedFileEntry, FileChangeCategory, TurnOutputEntry } from "../../lib/turn-summary";
import { FoldChevron } from "../../ui/fold-chevron";
import { Icon } from "../../ui/icons";
import { FILL } from "../../ui/surface-tokens";
import { MEASURE, TABULAR_STYLE } from "../../ui/typography-tokens";

const MAX_VISIBLE_ROWS = 3;

const CATEGORY_BAR_CLASS: Record<FileChangeCategory, string> = {
  core: "bg-foreground/55",
  tests: "bg-status-running",
  docs: "bg-brand-google",
  other: "bg-muted-foreground/40",
};

const OUTPUT_ICON: Record<TurnOutputEntry["kind"], string> = {
  video: "film",
  markdown: "file-text",
  html: "globe",
  file: "file",
};

function CategoryBar(props: { files: ChangedFileEntry[] }) {
  const segments = () => {
    const counts: Record<FileChangeCategory, number> = { core: 0, tests: 0, docs: 0, other: 0 };
    for (const f of props.files) counts[f.category] += 1;
    const total = Math.max(1, props.files.length);
    return (["core", "tests", "docs", "other"] as FileChangeCategory[])
      .filter((k) => counts[k] > 0)
      .map((k) => ({ key: k, flex: counts[k] / total }));
  };
  return (
    <View class="h-1 w-10 flex-row gap-[2px] overflow-hidden rounded-full">
      <Each of={segments()} key={(s) => s.key}>
        {(seg) => (
          <View
            class={`h-full rounded-full ${CATEGORY_BAR_CLASS[seg().key]}`}
            style={{ flexGrow: seg().flex }}
          />
        )}
      </Each>
    </View>
  );
}

export function FilesChangedCard(props: { files: ChangedFileEntry[] }) {
  const showAll = signal(false);
  const openDiffPath = signal<string | null>(null);
  const totalAdd = () => props.files.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = () => props.files.reduce((sum, f) => sum + f.deletions, 0);
  const hasMore = () => props.files.length > MAX_VISIBLE_ROWS;
  const visible = () => (showAll() || !hasMore() ? props.files : props.files.slice(0, MAX_VISIBLE_ROWS));

  return (
    <If when={props.files.length > 0}>
      <View
        testID="files-changed-card"
        style={{ borderCurve: "continuous" }}
        class={`w-full ${MEASURE.workTrace} overflow-hidden rounded-[12px] border-[0.5px] border-hairline bg-card`}
      >
        <View class="flex-row items-center gap-2 border-b-[0.5px] border-hairline px-3 py-2">
          <Icon name="file-code" size={15} tone="muted" />
          <Text class="text-[13px] font-medium text-foreground">
            {traceText().filesChanged(props.files.length)}
          </Text>
          <CategoryBar files={props.files} />
          <View class="flex-1" />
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
        </View>

        <Each of={visible()} key={(f) => f.path}>
          {(file) => {
            const diffOpen = () => openDiffPath() === file().path;
            return (
              <View class="border-b-[0.5px] border-hairline last:border-b-0">
                <Button
                  testID={`files-changed-row-${file().name}`}
                  onPress={() => {
                    if (file().diffLines.length === 0) return;
                    openDiffPath.set(diffOpen() ? null : file().path);
                  }}
                  class={`w-full flex-row items-center gap-2 px-3 py-2 ${FILL.idle} active:bg-foreground/[0.14]`}
                >
                  <View class={`h-1.5 w-1.5 shrink-0 rounded-full ${CATEGORY_BAR_CLASS[file().category]}`} />
                  <Text class="text-[13px] text-foreground shrink-0" style={{ numberOfLines: 1 }}>
                    {file().name}
                  </Text>
                  <If when={Boolean(file().dir)}>
                    <Text class="min-w-0 flex-1 font-mono text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {file().dir}
                    </Text>
                  </If>
                  <If when={!file().dir}>
                    <View class="flex-1" />
                  </If>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <If when={file().additions > 0}>
                      <Text class="font-mono text-[12px] text-status-running" style={TABULAR_STYLE}>
                        {`+${file().additions}`}
                      </Text>
                    </If>
                    <If when={file().deletions > 0}>
                      <Text class="font-mono text-[12px] text-status-error" style={TABULAR_STYLE}>
                        {`−${file().deletions}`}
                      </Text>
                    </If>
                    <If when={file().diffLines.length > 0}>
                      <FoldChevron open={diffOpen()} ms={150} />
                    </If>
                  </View>
                </Button>
                <If when={diffOpen() && file().diffLines.length > 0}>
                  <View testID={`files-changed-diff-${file().name}`} class="border-t-[0.5px] border-hairline bg-code-surface px-3 py-2 gap-0.5">
                    <Each of={file().diffLines} key={(line, i) => `${file().path}-${i}-${line}`}>
                      {(line) => (
                        <Text
                          class={`font-mono text-[12px] leading-[17px] ${
                            line().startsWith("+ ")
                              ? "text-status-running"
                              : line().startsWith("- ")
                                ? "text-status-error"
                                : "text-muted-foreground"
                          }`}
                        >
                          {line()}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            );
          }}
        </Each>

        <If when={hasMore()}>
          <Button
            testID="files-changed-toggle"
            onPress={() => showAll.update((v) => !v)}
            class={`w-full items-center border-t-[0.5px] border-hairline px-3 py-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Text class="text-[12px] text-muted-foreground">
              {showAll() ? traceText().showLess : traceText().showMoreFiles(props.files.length - MAX_VISIBLE_ROWS)}
            </Text>
          </Button>
        </If>
      </View>
    </If>
  );
}

export function TurnOutputsCard(props: {
  outputs: TurnOutputEntry[];
  onOpen?: (item: TurnOutputEntry) => void;
}) {
  const showAll = signal(false);
  const hasMore = () => props.outputs.length > MAX_VISIBLE_ROWS;
  const visible = () => (showAll() || !hasMore() ? props.outputs : props.outputs.slice(0, MAX_VISIBLE_ROWS));

  return (
    <If when={props.outputs.length > 0}>
      <View
        testID="turn-outputs-card"
        style={{ borderCurve: "continuous" }}
        class={`w-full ${MEASURE.workTrace} overflow-hidden rounded-[12px] border-[0.5px] border-hairline bg-card`}
      >
        <View class="flex-row items-center gap-2 border-b-[0.5px] border-hairline px-3 py-2">
          <Icon name="package" size={15} tone="muted" />
          <Text class="text-[13px] font-medium text-foreground">
            {traceText().outputsHeading(props.outputs.length)}
          </Text>
        </View>
        <Each of={visible()} key={(item) => item.id}>
          {(item) => (
            <Button
              testID={`turn-output-row-${item().id}`}
              onPress={() => props.onOpen?.(item())}
              class={`w-full flex-row items-center gap-2.5 border-b-[0.5px] border-hairline px-3 py-2 last:border-b-0 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Icon name={OUTPUT_ICON[item().kind]} size={15} tone="muted" />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                  {item().title}
                </Text>
                <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {item().subtitle}
                </Text>
              </View>
              <Icon name="chevron-right" size={12} tone="muted" />
            </Button>
          )}
        </Each>
        <If when={hasMore()}>
          <Button
            testID="turn-outputs-toggle"
            onPress={() => showAll.update((v) => !v)}
            class={`w-full items-center border-t-[0.5px] border-hairline px-3 py-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Text class="text-[12px] text-muted-foreground">
              {showAll() ? traceText().showLess : traceText().showMoreFiles(props.outputs.length - MAX_VISIBLE_ROWS)}
            </Text>
          </Button>
        </If>
      </View>
    </If>
  );
}
