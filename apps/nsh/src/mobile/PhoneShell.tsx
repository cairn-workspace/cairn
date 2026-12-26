import { Text, View } from "nsh";
import { t } from "../i18n";
import { NavPage, NavStack } from "nsh/base";
import { AccountLoginSheet } from "../components/AccountLoginSheet";
import { ConnectionNotice } from "../components/ConnectionNotice";
import { ConversationPane } from "../components/ConversationPane";
import { RightTabBody } from "../components/RightPanel";
import { ConnectSheets } from "../components/ConnectSheets";
import { withLatinSpaces } from "../lib/task-standing";
import { rightTabs, settingsOpen } from "../store/app-store";
import { PhoneBack, TopBar } from "../ui/top-bar";
import { PhoneHome } from "./PhoneHome";
import { PhoneMake } from "./PhoneMake";
import { PhoneSessionsSheet } from "./PhoneSessionsSheet";
import { PhoneTabDock } from "./PhoneTabDock";
import { followRoutes, followStore, goBack, phoneNav, type PhoneRoute } from "./phone-nav";
import { PhoneSettingsSection, PhoneSettingsSheet } from "./PhoneSettings";

function PanelPage(props: { tabId: string }) {
  const tab = () => rightTabs().find((t) => t.id === props.tabId);
  return (
    <View testID="right-panel" class="flex-1 bg-panel">
      <TopBar>
        <Text testID="phone-panel-title" class="min-w-0 flex-1 pl-3 text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
          {withLatinSpaces(tab()?.title ?? "")}
        </Text>
      </TopBar>
      <Each of={tab() ? [tab()!] : []} key={(t) => t.id}>
        {(shown) => <RightTabBody tab={shown()} />}
      </Each>
    </View>
  );
}

function Page(props: { route: PhoneRoute }) {
  const route = props.route;
  if (route.name === "home") {
    return (
      <>
        <PhoneHome />
        <ConnectionNotice />
        <PhoneTabDock />
      </>
    );
  }
  if (route.name === "make") return <PhoneMake />;
  if (route.name === "conversation") return <ConversationPane />;
  if (route.name === "panel") return <PanelPage tabId={route.tabId} />;
  return <PhoneSettingsSection section={route.section} />;
}

export function PhoneShell() {
  followStore();
  const onSettingsSection = () => phoneNav.routes().some((route) => route.name === "settings-section");
  return (
    <>
      <NavStack state={phoneNav} class="flex-1" onChange={(e) => followRoutes(e.routes)}>
        {(route) => (
          <NavPage headerVisible={false}>
            <PhoneBack.Provider value={route.name === "home" || route.name === "make" ? null : { label: t("phone.back"), go: goBack }}>
              <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
                <Page route={route} />
              </View>
            </PhoneBack.Provider>
          </NavPage>
        )}
      </NavStack>
      <PhoneSettingsSheet open={settingsOpen() && !onSettingsSection()} onClose={() => settingsOpen.set(false)} />
      <PhoneSessionsSheet />
      <ConnectSheets />
      <AccountLoginSheet window="settings" />
    </>
  );
}
