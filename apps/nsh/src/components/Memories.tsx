import { effect, linkedSignal, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import type { CairnMemory } from "../api/types";
import { formatRelativeAge } from "../lib/format";
import { memoryPreview } from "../lib/memory-preview";
import { bootstrapData, loadMemories, memories, memoriesError, memoriesLoading, removeMemory, saveMemoryEdit } from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { SHEET_TEXTAREA } from "../ui/fields";
import { SkeletonRows } from "../ui/loading";
import { OptionDetail, OptionHeading } from "../ui/option-row";
import { SettingsGroup } from "../ui/primitives";
import { EmptyState, SearchField } from "../ui/search-field";
import { FormSheet, SheetButton } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";

const nameOf = (memory: CairnMemory) => memory.title ?? memory.name ?? memory.path ?? memory.id;
const textOf = (memory: CairnMemory) => memory.content ?? memory.body ?? "";

function MemorySheet(props: { memory: CairnMemory | null; onClose: () => void }) {
  const editing = () => props.memory;
  const draft = linkedSignal(() => (editing() ? textOf(editing()!) : ""));
  const busy = signal(false);
  const run = async (work: (memory: CairnMemory) => Promise<boolean>) => {
    const memory = editing();
    if (!memory || busy()) return;
    busy.set(true);
    const done = await work(memory);
    busy.set(false);
    if (done) props.onClose();
  };
  const askToRemove = async () => {
    const memory = editing();
    if (!memory) return;
    const answer = await AlertDialog.show({
      title: `删除「${nameOf(memory)}」？`,
      description: "以后的任务不再读到它，删除后找不回来。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: "删除", role: "destructive" },
      ],
    });
    if (answer.action === "delete") await run((held) => removeMemory(held.id));
  };
  return (
    <FormSheet
      testID="memory-sheet"
      open={editing() !== null}
      width={600}
      title={editing() ? nameOf(editing()!) : ""}
      named
      headerAccessory={
        <Text class="text-[12px] text-muted-foreground">{editing() ? `更新于 ${formatRelativeAge(editing()!.updatedAt)}` : ""}</Text>
      }
      confirm="保存"
      busy={busy()}
      disabled={!draft().trim() || (editing() !== null && draft() === textOf(editing()!))}
      onConfirm={() => void run((memory) => saveMemoryEdit(memory.id, draft(), memory.title ?? undefined))}
      onClose={props.onClose}
      footer={<SheetButton testID="memory-delete" label="删除…" disabled={busy()} onPress={() => void askToRemove()} />}
    >
      <Input
        testID="memory-editor"
        accessibilityLabel="记忆内容"
        autoFocus
        multiline
        value={draft()}
        onChange={(e) => draft.set(e.value)}
        style={{ borderCurve: "continuous" }}
        class={`min-h-[200px] max-h-[420px] ${SHEET_TEXTAREA}`}
      />
    </FormSheet>
  );
}

function MemoryRow(props: { memory: CairnMemory; onOpen: () => void }) {
  const preview = () => memoryPreview(textOf(props.memory), nameOf(props.memory));
  return (
    <Button
      testID={`memory-row-${props.memory.id}`}
      onPress={props.onOpen}
      style={{ borderCurve: "continuous" }}
      class={`gap-0.5 rounded-[10px] px-2 py-2 ${FILL.idle}`}
    >
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
          {nameOf(props.memory)}
        </Text>
        <OptionDetail text={formatRelativeAge(props.memory.updatedAt)} />
      </View>
      <If when={preview()}>
        <Text class="text-[12px] text-muted-foreground leading-[17px]" style={{ numberOfLines: 1 }}>
          {preview()}
        </Text>
      </If>
    </Button>
  );
}

const FIRST_MEMORIES = 3;

export function ProjectMemories(props: { projectId: string }) {
  const editing = signal<CairnMemory | null>(null);
  const all = signal(false);
  const mine = () => memories().filter((m) => m.projectId === props.projectId);
  const shown = () => (all() ? mine() : mine().slice(0, FIRST_MEMORIES));
  effect(() => {
    if (props.projectId) untracked(() => void loadMemories());
  });
  return (
    <SettingsGroup title="项目记忆" note={mine().length > 0 ? `${mine().length} 条` : undefined}>
      <View testID="project-memories" class="-mx-2 py-1.5">
        <If when={mine().length === 0}>
          <Text class="px-2 py-1.5 text-[13px] text-muted-foreground">
            {memoriesError() ? "记忆没有加载出来" : memoriesLoading() ? "正在加载…" : "Cairn 在这个项目里记住的约定会出现在这里。"}
          </Text>
        </If>
        <Each of={shown()} key={(m) => m.id}>
          {(m) => <MemoryRow memory={m()} onOpen={() => editing.set(m())} />}
        </Each>
        <If when={mine().length > FIRST_MEMORIES}>
          <Button
            testID="project-memories-all"
            onPress={() => all.update((on) => !on)}
            style={{ borderCurve: "continuous" }}
            class={`rounded-[10px] px-2 py-2 ${FILL.idle}`}
          >
            <Text class="text-[13px] text-muted-foreground">{all() ? "收起" : `显示全部 ${mine().length} 条`}</Text>
          </Button>
        </If>
      </View>
      <MemorySheet memory={editing()} onClose={() => editing.set(null)} />
    </SettingsGroup>
  );
}

export function MemoryPanel() {
  const editing = signal<CairnMemory | null>(null);
  const query = signal("");
  const scope = (id?: string | null) => (id ? (bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "项目") : "全局");
  const matches = () => {
    const wanted = query().trim().toLowerCase();
    return memories().filter(
      (m) => [scope(m.projectId), m.title, m.name, m.path, m.content, m.body].join(" ").toLowerCase().includes(wanted),
    );
  };
  const groups = () => {
    const byScope = new Map<string, CairnMemory[]>();
    for (const m of matches()) byScope.set(scope(m.projectId), [...(byScope.get(scope(m.projectId)) ?? []), m]);
    return [...byScope].map(([name, items]) => ({ name, items })).sort((a, b) => Number(b.name === "全局") - Number(a.name === "全局"));
  };
  const loadingFirst = () => memoriesLoading() && memories().length === 0;

  return (
    <View class="flex-1">
      <View class="px-3 pb-2 pt-1">
        <SearchField testID="memory-search" value={query()} onChange={(v) => query.set(v)} placeholder="搜索记忆" />
      </View>
      <AppScroll fadeEdges class="flex-1" contentClass="px-3 pb-6 min-h-full">
        <If when={loadingFirst()}>
          <SkeletonRows label="正在加载记忆" icon={false} count={5} />
        </If>
        <If when={memoriesError()}>
          <EmptyState title="记忆没有加载出来" detail={memoriesError() ?? undefined} action={{ label: "重试", onPress: () => void loadMemories() }} />
        </If>
        <If when={!memoriesLoading() && !memoriesError() && memories().length === 0}>
          <EmptyState title="还没有记忆" detail="Cairn 记住的偏好和约定会出现在这里。" />
        </If>
        <If when={memories().length > 0 && matches().length === 0}>
          <EmptyState title="没有匹配的记忆" />
        </If>
        <Each of={groups()} key={(g) => g.name}>
          {(group) => (
            <View>
              <OptionHeading label={group().name} />
              <Each of={group().items} key={(m) => m.id}>
                {(m) => <MemoryRow memory={m()} onOpen={() => editing.set(m())} />}
              </Each>
            </View>
          )}
        </Each>
      </AppScroll>
      <MemorySheet memory={editing()} onClose={() => editing.set(null)} />
    </View>
  );
}
