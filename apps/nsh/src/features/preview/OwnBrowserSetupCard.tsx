import { cleanup, computed, effect, openUrl, signal, Text, untracked, View } from "nsh";
import type { CairnMessage } from "../../api/types";
import { t } from "../../i18n";
import { describeBrowserCapability } from "../../lib/local-capabilities";
import {
  latestOwnBrowserSetup,
  OWN_BROWSER_EXTENSION_URL,
  type OwnBrowserSetupCardData,
  ownBrowserSetupCopy,
  ownBrowserStepCheckMessage,
} from "../../lib/own-browser-setup";
import { bootstrapData, computers, refreshBootstrapQuiet } from "../../store/app-store";
import { NoticeCard } from "../../ui/notice-card";
import { MacButton } from "../../ui/primitives";

const POLL_MS = 3_000;

export function OwnBrowserSetupCard(props: {
  card: OwnBrowserSetupCardData;
  idPrefix?: string;
  ownChromeReady?: () => boolean;
  onCheckConnection?: () => Promise<boolean>;
  onContinue: () => void;
  onSkip: () => void;
}) {
  const checking = signal(false);
  const stuckReason = signal<string | null>(null);
  const collapsed = signal(false);
  let lastCardId = props.card.id;
  let wasReady = untracked(() => props.ownChromeReady?.() === true);
  let autoContinuedId: string | null = null;

  const prefix = () => props.idPrefix ?? "own-browser-setup";
  const copy = () => ownBrowserSetupCopy(props.card.setup);

  effect(() => {
    const id = props.card.id;
    const ready = props.ownChromeReady?.() === true;
    if (id !== lastCardId) {
      lastCardId = id;
      collapsed.set(false);
      stuckReason.set(null);
      wasReady = ready;
      return;
    }
    if (ready && !wasReady && autoContinuedId !== id) {
      autoContinuedId = id;
      collapsed.set(true);
      stuckReason.set(null);
      untracked(() => props.onContinue());
    }
    wasReady = ready;
  });

  const retryStep = async () => {
    if (checking()) return;
    checking.set(true);
    try {
      const ready = props.onCheckConnection ? await props.onCheckConnection() : props.ownChromeReady?.() === true;
      if (ready) {
        autoContinuedId = props.card.id;
        collapsed.set(true);
        stuckReason.set(null);
        props.onContinue();
        return;
      }
      stuckReason.set(ownBrowserStepCheckMessage(props.card.setup));
    } finally {
      checking.set(false);
    }
  };

  if (props.onCheckConnection) {
    const timer = setInterval(() => {
      if (collapsed() || checking()) return;
      void props.onCheckConnection?.().then((ready) => {
        if (!ready || autoContinuedId === props.card.id) return;
        autoContinuedId = props.card.id;
        collapsed.set(true);
        stuckReason.set(null);
        props.onContinue();
      });
    }, POLL_MS);
    cleanup(() => clearInterval(timer));
  }

  const detailText = () => `${copy().stepBadge} · ${copy().detail}`;

  return (
    <If when={!collapsed()}>
      <NoticeCard
        testID={`${prefix()}-card`}
        titleTestID={`${prefix()}-title`}
        tone={stuckReason() ? "error" : "waiting"}
        title={copy().title}
        detail={detailText()}
      >
        <If when={stuckReason() !== null}>
          <Text testID={`${prefix()}-stuck`} class="w-full text-[12px] text-destructive">
            {stuckReason()}
          </Text>
        </If>
        <If when={copy().code !== null}>
          <View
            testID={`${prefix()}-code`}
            class="rounded-[6px] border-[0.5px] border-hairline bg-background px-2.5 py-1"
          >
            <Text class="font-mono text-[13px] font-semibold text-foreground">{copy().code}</Text>
          </View>
        </If>
        <If when={copy().primaryKind === "install"}>
          <MacButton
            testID={`${prefix()}-install`}
            variant="primary"
            label={copy().primaryLabel}
            onPress={() => void openUrl(OWN_BROWSER_EXTENSION_URL)}
          />
        </If>
        <If when={copy().primaryKind === "continue"}>
          <MacButton
            testID={`${prefix()}-continue`}
            variant="primary"
            label={copy().primaryLabel}
            onPress={() => {
              collapsed.set(true);
              props.onContinue();
            }}
          />
        </If>
        <MacButton
          testID={`${prefix()}-retry`}
          label={t("ownBrowser.retry")}
          busy={checking()}
          onPress={() => void retryStep()}
        />
        <MacButton
          testID={`${prefix()}-skip`}
          label={t("ownBrowser.skip")}
          onPress={() => {
            collapsed.set(true);
            props.onSkip();
          }}
        />
      </NoticeCard>
    </If>
  );
}

export function OwnBrowserSetupPanel(props: {
  messages: readonly CairnMessage[];
  onSend: (text: string) => void;
}) {
  const dismissedId = signal<string | null>(null);
  const activeCard = computed(() => {
    const found = latestOwnBrowserSetup(props.messages);
    if (!found || found.id === dismissedId()) return null;
    return found;
  });
  const ownChromeReady = () =>
    describeBrowserCapability({
      machines: bootstrapData()?.machines ?? [],
      computers: computers(),
    }).ownChromeReady;
  const checkConnection = async () => {
    await refreshBootstrapQuiet();
    return ownChromeReady();
  };
  return (
    <If when={activeCard()}>
      {(card) => (
        <OwnBrowserSetupCard
          card={card()}
          ownChromeReady={ownChromeReady}
          onCheckConnection={checkConnection}
          onContinue={() => {
            dismissedId.set(card().id);
            props.onSend(t("ownBrowser.continuePrompt"));
          }}
          onSkip={() => {
            dismissedId.set(card().id);
            props.onSend(t("ownBrowser.skipPrompt"));
          }}
        />
      )}
    </If>
  );
}
