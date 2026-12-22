import { computed, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnMachine, MachineAccountEntry, ModelCatalogItem } from "../api/types";
import { ACCOUNT_VENDORS } from "../../../../packages/shared/src/records/runner-accounts";
import {
  accountsOnHosts,
  accountTitle,
  accountTrouble,
  accountVendorOf,
  repeatsEarlierAccount,
  quotaLines,
  sourceOfVendor,
} from "../lib/accounts";
import { effortName, providerName } from "../lib/format";
import {
  beginAccountLogin,
  bootstrapData,
  catalogLabel,
  modelCatalog,
  openNativeMenu,
  refreshBootstrapQuiet,
  saveCoordinator,
  SERVER_HOST_ID,
  settingsQuery,
  showToast,
  switchMachineAccount,
  testTeamProvider,
} from "../store/app-store";
import { Icon, MachineMark, ModelMark, SourceMark } from "../ui/icons";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { RowMenuButton } from "../ui/settings-parts";
import { accountHosts, addAccount, hostTitle, QuotaRow, removeAccount, signInItems } from "./AccountParts";
import { AddProviderSheet } from "./ProviderChoices";

interface Offer {
  key: string;
  label: string;
  models: ModelCatalogItem[];
}

interface Source extends Offer {
  vendor: string | null;
  offers: Offer[];
}

const SOLD_BY: Record<string, string> = { "opencode-go": "opencode" };

const sources = computed<Source[]>(() => {
  const byKey = new Map<string, Source>();
  const sourceOf = (key: string, label: string) => {
    const vendor = accountVendorOf(key);
    const made: Source = byKey.get(key) ?? { key, label, vendor, models: [], offers: [] };
    byKey.set(key, made);
    return made;
  };
  for (const group of modelCatalog()) {
    if (group.key === "favorites" || group.key === "auto") continue;
    if (group.runnable === false || group.models.length === 0) continue;
    const label = providerName(group.key, group.label);
    const key = SOLD_BY[group.key] ?? group.key;
    const source = sourceOf(key, key === group.key ? label : providerName(key));
    source.offers.push({ key: group.key, label, models: group.models });
    source.models.push(...group.models);
  }
  for (const vendor of ACCOUNT_VENDORS) {
    if (accountsOnHosts(accountHosts(), vendor).length === 0) continue;
    if (![...byKey.values()].some((s) => s.vendor === vendor)) sourceOf(sourceOfVendor(vendor), providerName(vendor));
  }
  const listed = [...byKey.values()];
  return [...listed.filter((s) => s.vendor), ...listed.filter((s) => !s.vendor)];
});

type Route = { provider: string; modelId: string; level: string | null };

function DefaultModel() {
  const pending = signal<Route | null>(null);
  const settings = () => bootstrapData()?.routingSettings;
  const rule = () => settings()?.rules.find((r) => r.use === "coordinator");
  const saved = (): Route | null => {
    const to = rule() ?? settings()?.coordinatorDefault;
    return to?.provider && to.modelId ? { provider: to.provider, modelId: to.modelId, level: rule()?.thinkingLevel ?? null } : null;
  };
  const route = () => pending() ?? saved();
  const groups = () => modelCatalog().filter((g) => g.key !== "favorites" && g.key !== "auto" && g.runnable !== false);
  const favorites = () => modelCatalog().find((g) => g.key === "favorites")?.models ?? [];
  const entry = () =>
    groups()
      .flatMap((g) => g.models)
      .find((m) => m.provider === route()?.provider && m.modelId === route()?.modelId);
  const levels = () => (entry()?.thinkingLevels ?? []).filter((level) => level !== "auto");
  const label = () => {
    const to = route();
    return to?.modelId ? (entry()?.label ?? catalogLabel(to.provider, to.modelId)) : "未选择";
  };

  const save = async (next: Route) => {
    if (pending()) return;
    pending.set(next);
    try {
      await saveCoordinator(next.provider, next.modelId, next.level, rule()?.updatedAt);
    } catch (err) {
      const moved = String(err).includes("409");
      if (moved) await refreshBootstrapQuiet();
      showToast(moved ? "别处刚改过默认模型，已显示最新的，请再选一次" : "默认模型没有保存，请检查连接后再试");
    } finally {
      pending.set(null);
    }
  };
  const item = (m: ModelCatalogItem) => ({
    label: m.label,
    checked: m.provider === route()?.provider && m.modelId === route()?.modelId,
    disabled: m.runnable === false,
    onSelect: () => void save({ provider: m.provider, modelId: m.modelId, level: null }),
  });
  const modelItems = () => {
    const pickable = favorites().filter((f) =>
      groups().some((g) => g.models.some((m) => m.provider === f.provider && m.modelId === f.modelId && m.runnable !== false)),
    );
    return [
      ...pickable.map((f) => ({ ...item(f), label: `${f.label}（${providerName(f.provider)}）` })),
      pickable.length > 0 && { type: "separator" as const },
      ...groups()
        .filter((g) => g.models.length > 0)
        .map((g) => ({ label: providerName(g.key, g.label), submenu: g.models.map(item) })),
    ];
  };
  const trouble = () => settings()?.ruleIssues?.some((issue) => issue.use === "coordinator") === true;

  return (
    <SettingsGroup title="默认模型">
      <SettingsRow label="模型" description={trouble() ? "现在用不了，请换一个" : "没有单独选过模型的主对话用它"}>
        <PopUpButton
          testID="route-model"
          accessibilityLabel="默认模型"
          value={label()}
          icon={<ModelMark provider={route()?.provider} modelId={route()?.modelId ?? ""} size={15} />}
          items={modelItems}
        />
      </SettingsRow>
      <SettingsRow label="思考强度">
        <PopUpButton
          testID="route-effort"
          accessibilityLabel="思考强度"
          disabled={levels().length === 0}
          value={levels().length === 0 ? "这个模型不能调" : effortName(route()?.level ?? null)}
          items={() =>
            [null, ...levels()].map((level) => ({
              label: effortName(level),
              checked: (route()?.level ?? null) === level,
              onSelect: () => {
                const to = route();
                if (to) void save({ ...to, level });
              },
            }))
          }
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

function AccountRow(props: {
  host: CairnMachine;
  vendor: string;
  account: MachineAccountEntry;
  current: boolean;
  repeated: boolean;
}) {
  const detail = () =>
    [
      accountTrouble(props.account) ?? props.account.plan,
      props.account.hostLogin ? "这台机器上原本就登录着的账号" : null,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <View testID={`account-${props.host.id}-${props.account.id}`} class="gap-1 border-b-[0.5px] border-hairline py-2 last:border-b-0">
      <View class="min-h-[30px] flex-row items-center gap-2">
        <View class="min-w-0 flex-1">
          <View class="flex-row items-center gap-1.5">
            <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
              {accountTitle(props.account)}
            </Text>
            <If when={props.repeated}>
              <Text testID={`account-repeated-${props.account.id}`} class="shrink-0 text-[11px] text-status-waiting">
                重复登录，可以移除
              </Text>
            </If>
          </View>
          <If when={detail()}>
            <Text class={`text-[11px] ${accountTrouble(props.account) ? "text-status-waiting" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
              {detail()}
            </Text>
          </If>
        </View>
        <If when={props.current}>
          <Text class="px-2 text-[12px] text-muted-foreground">使用中</Text>
        </If>
        <If when={!props.current}>
          <MacButton
            testID={`account-use-${props.account.id}`}
            label="使用"
            disabled={!props.host.online}
            onPress={() => void switchMachineAccount(props.host.id, props.vendor, props.account.id, accountTitle(props.account))}
          />
        </If>
        <RowMenuButton
          testID={`account-menu-${props.account.id}`}
          accessibilityLabel={`${accountTitle(props.account)} 的更多操作`}
          onPress={() =>
            openNativeMenu([
              {
                label: "重新登录…",
                disabled: !props.host.online,
                onSelect: () =>
                  void beginAccountLogin({
                    hostId: props.host.id,
                    hostName: hostTitle(props.host),
                    vendor: props.vendor,
                    window: "settings",
                    accountId: props.account.id,
                  }),
              },
              { type: "separator" },
              {
                label: "移除…",
                disabled: !props.host.online,
                onSelect: () => void removeAccount(props.host, props.vendor, props.account),
              },
            ])
          }
        />
      </View>
      <Each of={quotaLines(props.account)} key={(q) => q.id}>
        {(q) => <QuotaRow line={q()} barWidth={72} />}
      </Each>
    </View>
  );
}

function VendorAccounts(props: { vendor: string }) {
  const held = () => accountsOnHosts(accountHosts(), props.vendor);
  const offers = () => signInItems(props.vendor, "settings");
  return (
    <View testID="vendor-accounts" class="gap-1">
      <View class="h-7 flex-row items-center justify-between">
        <Text class="text-[12px] font-medium text-muted-foreground">账号</Text>
        <If when={offers().length > 0}>
          <MacButton testID="account-add" label="添加账号…" onPress={() => openNativeMenu(offers())} />
        </If>
      </View>
      <If when={held().length === 0}>
        <Text class="py-2 text-[12px] text-muted-foreground">还没有登录账号</Text>
      </If>
      <Each of={held()} key={(h) => h.host.id}>
        {(h) => (
          <View class="pt-1">
            <View class="h-6 flex-row items-center gap-1.5">
              <MachineMark machine={h().host} size={20} />
              <Text class="text-[12px] font-medium text-foreground">{hostTitle(h().host)}</Text>
              <If when={!h().host.online}>
                <Text class="text-[11px] text-muted-foreground">离线</Text>
              </If>
              <If when={h().host.id === SERVER_HOST_ID}>
                <Text class="text-[11px] text-muted-foreground">只给主对话用</Text>
              </If>
            </View>
            <View class="pl-[26px]">
              <Each of={h().slot.accounts} key={(a) => a.id}>
                {(a) => (
                  <AccountRow
                    host={h().host}
                    vendor={props.vendor}
                    account={a()}
                    repeated={repeatsEarlierAccount(h().slot.accounts, a())}
                    current={h().slot.activeAccountId === a().id || h().slot.accounts.length === 1}
                  />
                )}
              </Each>
              <If when={h().slot.accounts.length === 0 ? h().slot.detected : null}>
                {(found) => (
                  <View class="min-h-[38px] flex-row items-center gap-2">
                    <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                      {found().identity ?? "这台机器上已有登录"}
                    </Text>
                    <MacButton
                      testID={`account-import-${h().host.id}-${props.vendor}`}
                      label="导入"
                      disabled={!h().host.online}
                      onPress={() => void addAccount(h().host, props.vendor, "settings")}
                    />
                  </View>
                )}
              </If>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

function SourceRow(props: { source: Source; active: boolean; onPick: () => void }) {
  return (
    <Button
      testID={`source-${props.source.key}`}
      selected={props.active}
      onPressDown={props.onPick}
      onPress={props.onPick}
      style={{ borderCurve: "continuous" }}
      class={`h-8 flex-row items-center gap-2 rounded-[8px] px-2.5 ${
        props.active ? "bg-foreground/[0.08]" : "hover:bg-foreground/[0.04]"
      }`}
    >
      <SourceMark provider={props.source.key} size={15} />
      <Text
        class="min-w-0 flex-1 text-[13px] text-foreground"
        style={{ numberOfLines: 1 }}
      >
        {props.source.label}
      </Text>
    </Button>
  );
}

function ModelLine(props: { model: ModelCatalogItem }) {
  return (
    <View class="h-8 flex-row items-center gap-2.5">
      <ModelMark provider={props.model.provider} modelId={props.model.modelId} size={15} />
      <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
        {props.model.label}
      </Text>
      <If when={props.model.runnable === false}>
        <Text class="text-[11px] text-muted-foreground">不可用</Text>
      </If>
    </View>
  );
}

function OfferModels(props: { offer: Offer; titled: boolean }) {
  const endpoint = () =>
    (bootstrapData()?.providers?.providers ?? []).find((p) => (p.providerId ?? p.id) === props.offer.key) ?? null;
  return (
    <View class="gap-0.5">
      <View class="min-h-7 flex-row items-center gap-2">
        <Text class="text-[12px] font-medium text-muted-foreground">
          {props.titled ? props.offer.label : "模型"} · {props.offer.models.length}
        </Text>
        <If when={endpoint()}>
          {(provider) => (
            <>
              <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {provider().baseUrl ?? ""}
              </Text>
              <MacButton
                label="测试连接"
                onPress={() => void testTeamProvider(provider().id!, props.offer.label)}
              />
            </>
          )}
        </If>
      </View>
      <Each of={props.offer.models} key={(m) => m.id}>
        {(m) => <ModelLine model={m()} />}
      </Each>
    </View>
  );
}

export function ModelsSection() {
  const picked = signal("");
  const adding = signal(false);
  const filter = () => settingsQuery().trim().toLowerCase();
  const shown = computed(() =>
    sources().flatMap((s) => {
      const matches = (m: ModelCatalogItem) => `${s.label} ${s.key} ${m.label} ${m.modelId}`.toLowerCase().includes(filter());
      const offers = s.offers.map((o) => ({ ...o, models: o.models.filter(matches) })).filter((o) => o.models.length > 0);
      return !filter() || offers.length > 0 || s.label.toLowerCase().includes(filter()) ? [{ ...s, offers }] : [];
    }),
  );
  const current = () => shown().find((s) => s.key === picked()) ?? shown()[0] ?? null;

  return (
    <View class="gap-5">
      <DefaultModel />
      <View class="gap-1.5">
        <Text class="px-3.5 text-[13px] font-medium text-foreground">账号与模型</Text>
        <View class="min-h-[380px] flex-row overflow-hidden rounded-[16px] bg-card" style={{ borderCurve: "continuous" }}>
          <View class="w-[184px] shrink-0 justify-between gap-2 border-r-[0.5px] border-hairline p-2">
            <View class="gap-0.5">
              <Each of={shown()} key={(s) => s.key}>
                {(s) => <SourceRow source={s()} active={current()?.key === s().key} onPick={() => picked.set(s().key)} />}
              </Each>
            </View>
            <Button
              testID="provider-add"
              onPress={() => adding.set(true)}
              style={{ borderCurve: "continuous" }}
              class="h-8 flex-row items-center gap-2 rounded-[8px] px-2.5 hover:bg-foreground/[0.04] active:bg-foreground/[0.08]"
            >
              <Icon name="plus" size={15} tone="muted" />
              <Text class="text-[13px] text-foreground">添加服务商…</Text>
            </Button>
          </View>
          <View class="min-w-0 flex-1 gap-3 p-3.5">
            <If when={!current()}>
              <Text class="py-8 text-center text-[13px] text-muted-foreground">
                {filter() ? "没有匹配的模型或服务商" : "还没有服务商，先添加一个"}
              </Text>
            </If>
            <If when={current()?.vendor}>{(vendor) => <VendorAccounts vendor={vendor()} />}</If>
            <If when={current()}>
              {(source) => (
                <>
                  <If when={source().offers.length === 0}>
                    <Text class="text-[12px] text-muted-foreground">还没有可用的模型</Text>
                  </If>
                  <Each of={source().offers} key={(o) => o.key}>
                    {(o) => <OfferModels offer={o()} titled={source().offers.length > 1} />}
                  </Each>
                </>
              )}
            </If>
          </View>
        </View>
      </View>
      <AddProviderSheet open={adding()} onClose={() => adding.set(false)} />
    </View>
  );
}
