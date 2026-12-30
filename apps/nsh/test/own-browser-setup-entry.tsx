import { mount, signal, Text, View } from "nsh";
import { OwnBrowserSetupCard } from "../src/features/preview/OwnBrowserSetupCard";
import type { OwnBrowserSetupCardData } from "../src/lib/own-browser-setup";
import { MacButton } from "../src/ui/primitives";

const STATES: Record<"not-connected" | "pairing" | "paused", OwnBrowserSetupCardData> = {
  "not-connected": { id: "m-1", setup: { state: "not-connected" } },
  pairing: { id: "m-2", setup: { state: "pairing", code: "482 910" } },
  paused: { id: "m-3", setup: { state: "paused" } },
};

const active = signal<"not-connected" | "pairing" | "paused">("not-connected");
const connected = signal(false);
const lastAction = signal("idle");

mount(() => (
  <View testID="own-browser-stage" class="flex-1 bg-background px-8 pt-14 pb-8 gap-5">
    <OwnBrowserSetupCard
      card={STATES[active()]}
      ownChromeReady={connected}
      onCheckConnection={async () => connected()}
      onContinue={() => lastAction.set(`continued:${active()}`)}
      onSkip={() => lastAction.set(`skipped:${active()}`)}
    />

    <View class="flex-row items-center gap-2">
      <MacButton
        testID="mode-not-connected"
        label="Step 1"
        onPress={() => {
          connected.set(false);
          active.set("not-connected");
        }}
      />
      <MacButton
        testID="mode-pairing"
        label="Step 2"
        onPress={() => {
          connected.set(false);
          active.set("pairing");
        }}
      />
      <MacButton
        testID="mode-paused"
        label="Paused"
        onPress={() => {
          connected.set(false);
          active.set("paused");
        }}
      />
      <MacButton
        testID="simulate-connect"
        label="Connect"
        onPress={() => connected.set(true)}
      />
      <Text testID="own-browser-action-log" class="text-[12px] text-muted-foreground pl-2">
        {lastAction()}
      </Text>
    </View>

    <View class="gap-3 pt-2">
      <OwnBrowserSetupCard
        idPrefix="preview-step1"
        card={STATES["not-connected"]}
        ownChromeReady={() => false}
        onContinue={() => {}}
        onSkip={() => {}}
      />
      <OwnBrowserSetupCard
        idPrefix="preview-step2"
        card={STATES.pairing}
        ownChromeReady={() => false}
        onContinue={() => {}}
        onSkip={() => {}}
      />
      <OwnBrowserSetupCard
        idPrefix="preview-paused"
        card={STATES.paused}
        ownChromeReady={() => false}
        onContinue={() => {}}
        onSkip={() => {}}
      />
    </View>
  </View>
));
