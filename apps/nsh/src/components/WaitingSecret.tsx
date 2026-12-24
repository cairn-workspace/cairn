import { computed, effect, signal, Text, untracked, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { keyIn, secretTitle, waitingSecret } from "../lib/secret-card";
import { messages } from "../store/app-store";
import type { Follow } from "../ui/follow-latest";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";
import { FILL } from "../ui/surface-tokens";
import { handKeyToCard } from "./SecretCard";

const BUTTONS_PX = 44;

export function createWaitingSecret(follow: Follow) {
  const wanted = computed(() => waitingSecret(messages()), { equals: (a, b) => a?.requestId === b?.requestId });
  const views = new Map<string, ViewRef>();
  const above = signal(false);
  const box = () => follow.boxOf(views.get(untracked(wanted)?.requestId ?? ""));
  const place = async () => {
    const at = await box();
    above.set(at !== null && at.top + at.height < TOP_BAR_HEIGHT + BUTTONS_PX);
  };
  const show = async () => {
    const at = await box();
    if (at) follow.bringTo(at, TOP_BAR_HEIGHT + 24);
  };
  effect(() => {
    void wanted();
    void messages().length;
    void follow.offset();
    setTimeout(() => void place(), 0);
  });
  return {
    outOfSight: () => (above() ? wanted() : null),
    show,
    onView: (requestId: string, view: ViewRef | undefined) => {
      if (view) views.set(requestId, view);
      else views.delete(requestId);
      void place();
    },
    keepBack: (text: string): string | null => {
      const card = untracked(wanted);
      const key = card ? keyIn(text) : null;
      if (!card || !key) return null;
      handKeyToCard(card.requestId, key);
      void show();
      return text.replace(key, "").replace(/ {2,}/g, " ").trim();
    },
  };
}

export function SecretJump(props: { secret: ReturnType<typeof createWaitingSecret> }) {
  return (
    <If when={props.secret.outOfSight()}>
      {(card) => (
        <FloatingSurface preset="capsule">
          <Button
            testID="secret-jump"
            onPress={() => void props.secret.show()}
            class={`h-[34px] flex-row items-center gap-2 rounded-full pl-3 pr-3.5 ${FILL.idle}`}
          >
            <Icon name="key" size={16} tone="fg" />
            <Text class="text-body text-foreground">{`还缺 ${secretTitle(card())}`}</Text>
            <Icon name="arrow-up" size={12} tone="muted" />
          </Button>
        </FloatingSurface>
      )}
    </If>
  );
}
