import { effect, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { CairnMemory } from "../api/types";
import { formatRelativeAge } from "../lib/format";
import { bootstrapData, loadMemories, memories, memoriesError, memoriesLoading, removeMemory, saveMemoryEdit } from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { SkeletonRows } from "../ui/loading";
import { OptionDetail, OptionHeading } from "../ui/option-row";
import { MacButton, SettingsGroup } from "../ui/primitives";
import { EmptyState, SearchField } from "../ui/search-field";
import { FILL } from "../ui/surface-tokens";

function MemoryEditor(props: { memory: CairnMemory; onDone: () => void }) {
  const draft = signal(props.memory.content ?? props.memory.body ?? "");
  const saving = signal(false);
  const save = async () => {
    saving.set(true);
    const ok = await saveMemoryEdit(props.memory.id, draft(), props.memory.title ?? undefined);
    saving.set(false);
    if (ok) props.onDone();
  };
  return (
    <View class="gap-2 px-2 pb-2.5">
      <Input
        testID="memory-editor"
        autoFocus
        value={draft()}
        onChange={(e) => draft.set(e.value)}
        multiline
        class="min-h-[96px] max-h-[280px] rounded-[10px] border-[0.5px] border-field-border bg-field p-2.5 text-[13px] text-foreground leading-[19px]"
      />
      <View class="flex-row items-center gap-1.5">
        <MacButton
          label="删除"
          onPress={() => void removeMemory(props.memory.id).then((ok) => ok && props.onDone())}
        />
        <View class="flex-1" />
        <MacButton label="取消" onPress={props.onDone} />
        <MacButton variant="primary" label={saving() ? "保存中…" : "保存"} disabled={saving()} onPress={() => void save()} />
      </View>
    </View>
  );
}

function MemoryRow(props: { memory: CairnMemory; editing: boolean; onEdit: (on: boolean) => void }) {
  const text = () => props.memory.content ?? props.memory.body ?? "";
  return (
    <View class={props.editing ? "my-1 rounded-[12px] bg-foreground/[0.04]" : ""}>
      <Button
        testID={`memory-row-${props.memory.id}`}
        onPress={() => props.onEdit(!props.editing)}
        style={{ borderCurve: "continuous" }}
        class={`gap-0.5 rounded-[10px] px-2 py-2 ${props.editing ? "" : FILL.idle}`}
      >
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
            {props.memory.title ?? props.memory.name ?? props.memory.path ?? props.memory.id}
          </Text>
          <If when={props.memory.layer === "core"}>
            <OptionDetail text="自动注入" />
          </If>
          <OptionDetail text={formatRelativeAge(props.memory.updatedAt)} />
        </View>
        <If when={!props.editing && text()}>
          <Text class="text-[12px] text-muted-foreground leading-[17px]" style={{ numberOfLines: 1 }}>
            {text().replace(/\s+/g, " ")}
          </Text>
        </If>
      </Button>
      <If when={props.editing}>
        <MemoryEditor memory={props.memory} onDone={() => props.onEdit(false)} />
      </If>
    </View>
  );
}

const FIRST_MEMORIES = 3;

export function ProjectMemories(props: { projectId: string }) {
  const editingId = signal<string | null>(null);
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
          {(m) => <MemoryRow memory={m()} editing={editingId() === m().id} onEdit={(on) => editingId.set(on ? m().id : null)} />}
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
    </SettingsGroup>
  );
}

export function MemoryPanel() {
  const editingId = signal<string | null>(null);
  const query = signal("");
  const scope = (id?: string | null) => (id ? (bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "项目") : "全局");
  const matches = () => {
    const wanted = query().trim().toLowerCase();
    return memories().filter(
      (m) => m.id === editingId() || [scope(m.projectId), m.title, m.name, m.path, m.content, m.body].join(" ").toLowerCase().includes(wanted),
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
                {(m) => <MemoryRow memory={m()} editing={editingId() === m().id} onEdit={(on) => editingId.set(on ? m().id : null)} />}
              </Each>
            </View>
          )}
        </Each>
      </AppScroll>
    </View>
  );
}
