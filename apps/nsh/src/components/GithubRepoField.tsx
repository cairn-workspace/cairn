import { effect, type JSX, openUrl, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { GithubRepoSummary } from "../api/types";
import { t } from "../i18n";
import { normalizeGithubRepoInput } from "../lib/git-settings";
import { isNotFound } from "../lib/request-error";
import {
  bootstrapData,
  cancelGithubAuth,
  connectGithubAccount,
  connectingAppId,
  githubCode,
  loadGithubRepos,
} from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { CopyButton } from "../ui/copy-button";
import { FieldFrame } from "../ui/fields";
import { BrandMark, Icon } from "../ui/icons";
import { LITERAL_TEXT } from "../ui/literal-text";
import { LoadingLine } from "../ui/loading";
import { OptionDetail, OptionRow } from "../ui/option-row";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";

export interface GithubRepoFieldProps {
  inputTestID: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  placeholder: string;
  accessibilityLabel?: string;
  autoFocus?: boolean;
  wrong?: boolean;
  inCard?: boolean;
  trailing?: JSX.Element;
}

export function GithubRepoField(props: GithubRepoFieldProps) {
  const repos = signal<GithubRepoSummary[]>([]);
  const grantReposUrl = signal<string | null>(null);
  const loading = signal(false);
  const settled = signal(false);
  const loadError = signal<string | null>(null);
  const serverDisconnected = signal(false);
  const listOpen = signal(false);
  const browsingAll = signal(false);
  let loadedForLogin = "";
  let requestSeq = 0;

  const githubLogin = () => bootstrapData()?.githubLogin?.trim() || "";
  const connected = () => Boolean(githubLogin()) && !serverDisconnected();
  const connecting = () => connectingAppId() === "github";

  const fetchRepos = async () => {
    const seq = ++requestSeq;
    loading.set(true);
    loadError.set(null);
    serverDisconnected.set(false);
    try {
      const data = await loadGithubRepos();
      if (seq !== requestSeq) return;
      repos.set(data.repos);
      grantReposUrl.set(data.grantReposUrl ?? null);
      settled.set(true);
    } catch (err) {
      if (seq !== requestSeq) return;
      if (isNotFound(err)) {
        serverDisconnected.set(true);
        repos.set([]);
        grantReposUrl.set(null);
        settled.set(true);
        return;
      }
      loadError.set(err instanceof Error ? err.message : String(err));
      settled.set(true);
    } finally {
      if (seq === requestSeq) loading.set(false);
    }
  };

  effect(() => {
    const login = githubLogin();
    if (!login) {
      loadedForLogin = "";
      return;
    }
    if (login === loadedForLogin) return;
    loadedForLogin = login;
    queueMicrotask(() => {
      if (!props.value.trim()) listOpen.set(true);
      void fetchRepos();
    });
  });

  const needle = () => {
    const raw = props.value.trim();
    return (normalizeGithubRepoInput(raw) ?? raw).toLowerCase();
  };

  const filteredRepos = () => {
    const q = needle();
    if (!q || browsingAll()) return repos();
    return repos().filter((r) => r.full_name.toLowerCase().includes(q));
  };

  const pickRepo = (fullName: string) => {
    props.onChange(fullName);
    browsingAll.set(false);
    listOpen.set(false);
  };

  const toggleList = () => {
    if (listOpen()) {
      listOpen.set(false);
      return;
    }
    browsingAll.set(true);
    listOpen.set(true);
    if (!settled() && !loading()) void fetchRepos();
  };

  const heading = () =>
    githubLogin()
      ? t("githubRepo.heading", { login: githubLogin() })
      : t("githubRepo.headingPlain");

  return (
    <View class="gap-2">
      <FieldFrame class="min-w-0 flex-1 pr-1.5" wrong={props.wrong}>
        <BrandMark vendor="github" size={16} />
        <Input
          {...LITERAL_TEXT}
          testID={props.inputTestID}
          autoFocus={props.autoFocus}
          accessibilityLabel={props.accessibilityLabel}
          value={props.value}
          onChange={(e) => {
            props.onChange(e.value);
            if (connected()) {
              browsingAll.set(false);
              listOpen.set(true);
            }
          }}
          onSubmit={() => props.onSubmit?.()}
          placeholder={props.placeholder}
          class="h-6 min-w-0 flex-1 text-[13px] text-foreground"
        />
        <If when={connected()}>
          <Button
            testID="github-repo-toggle"
            accessibilityLabel={t("githubRepo.browseToggle")}
            onPress={toggleList}
            class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
          >
            <Icon name="chevron-down" size={16} tone="muted" />
          </Button>
        </If>
        {props.trailing}
      </FieldFrame>

      <If when={connected() && listOpen()}>
        <View
          testID="github-repo-panel"
          style={{ borderCurve: "continuous" }}
          class={`overflow-hidden rounded-[12px] border-[0.5px] border-hairline ${props.inCard ? "bg-background" : "bg-card"}`}
        >
          <View class="flex-row items-center justify-between border-b-[0.5px] border-hairline px-3 py-1.5">
            <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {heading()}
            </Text>
            <Button
              testID="github-repo-refresh"
              accessibilityLabel={t("githubRepo.refresh")}
              disabled={loading()}
              onPress={() => void fetchRepos()}
              class={`h-6 w-6 shrink-0 items-center justify-center rounded-[7px] ${FILL.idle}`}
            >
              <Icon name="refresh-cw" size={12} tone="muted" />
            </Button>
          </View>

          <If when={loading()}>
            <View class="px-3 py-2.5">
              <LoadingLine testID="github-repo-loading" label={t("githubRepo.loading")} />
            </View>
          </If>

          <If when={!loading() && loadError()}>
            <View testID="github-repo-error" class="flex-row items-center gap-2 px-3 py-2.5">
              <Text class="min-w-0 flex-1 text-[12px] text-status-error">{loadError()}</Text>
              <MacButton
                testID="github-repo-retry"
                label={t("githubRepo.retry")}
                onPress={() => void fetchRepos()}
              />
            </View>
          </If>

          <If when={!loading() && !loadError() && settled()}>
            <If when={repos().length === 0}>
              <View testID="github-repo-empty" class="items-center gap-1 px-4 py-6">
                <Text class="text-center text-[13px] text-foreground">{t("githubRepo.emptyTitle")}</Text>
                <Text class="text-center text-[12px] text-muted-foreground">{t("githubRepo.emptyDetail")}</Text>
                <If when={grantReposUrl()}>
                  {(url) => (
                    <View class="pt-2">
                      <MacButton
                        testID="github-repo-grant-btn"
                        label={t("githubRepo.grantAccess")}
                        onPress={() => void openUrl(url())}
                      />
                    </View>
                  )}
                </If>
              </View>
            </If>

            <If when={repos().length > 0 && filteredRepos().length === 0}>
              <View testID="github-repo-no-match" class="items-center gap-1 px-4 py-6">
                <Text class="text-center text-[13px] text-foreground">{t("githubRepo.noMatchTitle")}</Text>
                <Text class="text-center text-[12px] text-muted-foreground">{t("githubRepo.noMatchDetail")}</Text>
              </View>
            </If>

            <If when={filteredRepos().length > 0}>
              <AppScroll fadeEdges class="max-h-[216px]" contentClass="p-1 gap-0.5">
                <Each of={filteredRepos()} key={(r) => String(r.id)}>
                  {(repo) => (
                    <OptionRow
                      testID={`github-repo-option-${repo().full_name}`}
                      icon={
                        <Icon
                          name={repo().private ? "lock" : "globe"}
                          size={12}
                          tone="muted"
                        />
                      }
                      label={repo().full_name}
                      selected={
                        (normalizeGithubRepoInput(props.value) ?? props.value.trim()).toLowerCase() ===
                        repo().full_name.toLowerCase()
                      }
                      trailing={
                        <View class="flex-row items-center gap-1.5">
                          <OptionDetail
                            text={
                              repo().private
                                ? t("githubRepo.privateBadge")
                                : t("githubRepo.publicBadge")
                            }
                          />
                          <If
                            when={
                              (normalizeGithubRepoInput(props.value) ?? props.value.trim()).toLowerCase() ===
                              repo().full_name.toLowerCase()
                            }
                          >
                            <Icon name="check" size={16} tone="fg" />
                          </If>
                        </View>
                      }
                      onPress={() => pickRepo(repo().full_name)}
                    />
                  )}
                </Each>
              </AppScroll>
            </If>
          </If>
        </View>
      </If>

      <If when={!connected()}>
        <If
          when={githubCode()}
          else={
            <View
              testID="github-repo-connect-row"
              style={{ borderCurve: "continuous" }}
              class={`flex-row items-center gap-2.5 rounded-[12px] border-[0.5px] border-hairline px-3 py-2 ${props.inCard ? "bg-background" : "bg-card"}`}
            >
              <BrandMark vendor="github" size={16} />
              <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground">
                {t("githubRepo.connectHint")}
              </Text>
              <If when={connecting()}>
                <MacButton
                  testID="github-repo-cancel-btn"
                  label={t("githubRepo.cancelButton")}
                  onPress={cancelGithubAuth}
                />
              </If>
              <MacButton
                testID="github-repo-connect-btn"
                label={t("githubRepo.connectButton")}
                busy={connecting()}
                disabled={connecting()}
                onPress={() => void connectGithubAccount()}
              />
            </View>
          }
        >
          {(code) => (
            <View
              testID="github-repo-device-code"
              style={{ borderCurve: "continuous" }}
              class={`gap-2 rounded-[12px] border-[0.5px] border-hairline px-3 py-2.5 ${props.inCard ? "bg-background" : "bg-card"}`}
            >
              <View class="flex-row items-center gap-2">
                <BrandMark vendor="github" size={16} />
                <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground">
                  {t("githubRepo.deviceCodeHint")}
                </Text>
                <MacButton
                  testID="github-repo-cancel-btn"
                  label={t("githubRepo.cancelButton")}
                  onPress={cancelGithubAuth}
                />
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text
                  testID="github-repo-code-value"
                  class="font-mono text-[16px] font-semibold text-foreground"
                  style={{ userSelect: "text" }}
                >
                  {code().code}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <CopyButton
                    testID="github-repo-copy-btn"
                    text={() => code().code}
                    label={t("githubRepo.copyCode")}
                    copiedLabel={t("githubRepo.copiedCode")}
                    showLabel
                  />
                  <MacButton
                    testID="github-repo-open-btn"
                    label={t("githubRepo.openGithub")}
                    onPress={() => void openUrl(code().url)}
                  />
                </View>
              </View>
            </View>
          )}
        </If>
      </If>
    </View>
  );
}
