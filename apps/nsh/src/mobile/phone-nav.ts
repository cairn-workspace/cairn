import { batch, cleanup, effect, untracked } from "nsh";
import { createNavStack } from "nsh/base";
import type { RightPanelTabKind, SettingsSectionId } from "../api/types";
import { isAdvancedSettingsSection } from "../lib/settings-nav";
import { activeRightTabId, activateRightTab, activeView, closeRightTab, needsPairing, phoneDrawerOpen, type PhoneRootTab, phoneRootTab, rightOpen, rightTabs, selectView, setPhoneRootTab, settingsOpen, settingsRequest, viewRequest } from "../store/app-store";

export type PhoneRoute =
  | { name: "home" }
  | { name: "make" }
  | { name: "conversation" }
  | { name: "panel"; tabId: string }
  | { name: "settings-section"; section: SettingsSectionId };

const HOME: PhoneRoute = { name: "home" };
const MAKE: PhoneRoute = { name: "make" };
const CONVERSATION: PhoneRoute = { name: "conversation" };
const CLOSES_WITH_ITS_PAGE: ReadonlySet<RightPanelTabKind> = new Set(["task-thread", "output-preview", "app", "computer-live", "terminal", "new-tab"]);

export const phoneNav = createNavStack<PhoneRoute>([HOME]);

export const goBack = () => phoneNav.pop();
export const openPhoneMake = () => {
  const routes = phoneNav.routes();
  if (routes.at(-1)?.name === "make") return;
  phoneNav.push(MAKE);
};

export function selectPhoneRootTab(tab: PhoneRootTab) {
  setPhoneRootTab(tab);
  if (tab === "chat" && untracked(activeView).kind !== "coordinator") {
    selectView({ kind: "coordinator" });
  }
  if (phoneNav.routes().length > 1) phoneNav.setRoutes([HOME]);
}

const isPanel = (route: PhoneRoute) => route.name === "panel";
let shownTabs: string[] = [];

export function followRoutes(routes: readonly PhoneRoute[]) {
  const now = routes.flatMap((route) => (route.name === "panel" ? [route.tabId] : []));
  const left = shownTabs.filter((id) => !now.includes(id));
  shownTabs = now;
  const top = routes.at(-1);
  batch(() => {
    rightOpen.set(false);
    if (routes.length > 1) phoneDrawerOpen.set(false);
    for (const id of left) {
      const tab = untracked(rightTabs).find((t) => t.id === id);
      if (tab && CLOSES_WITH_ITS_PAGE.has(tab.kind)) closeRightTab(id, { recordClosed: false });
    }
    rightOpen.set(false);
    if (top?.name === "panel") activateRightTab(top.tabId);
  });
}

export function followStore() {
  cleanup(() => {
    if (untracked(needsPairing)) {
      phoneDrawerOpen.set(false);
      settingsOpen.set(false);
      phoneRootTab.set("chat");
      phoneNav.setRoutes([HOME]);
    }
  });
  let lastView = untracked(viewRequest);
  effect(() => {
    const request = viewRequest();
    if (!request || request === lastView) return;
    lastView = request;
    untracked(() => {
      phoneDrawerOpen.set(false);
      settingsOpen.set(false);
      if (request.view.kind === "coordinator") {
        setPhoneRootTab("chat");
        phoneNav.setRoutes([HOME]);
        return;
      }
      phoneNav.setRoutes([HOME, CONVERSATION]);
    });
  });
  effect(() => {
    const tabs = rightTabs();
    const open = rightOpen();
    const id = activeRightTabId();
    untracked(() => {
      const routes = phoneNav.routes();
      const live = routes.filter((route) => route.name !== "panel" || tabs.some((tab) => tab.id === route.tabId));
      if (live.length < routes.length) return phoneNav.setRoutes(live);
      if (!open || !tabs.some((tab) => tab.id === id)) return;
      if (routes.length === 1 && routes[0]?.name === "home" && untracked(phoneRootTab) === "tabs") return;
      phoneDrawerOpen.set(false);
      const at = routes.findIndex((route) => route.name === "panel" && route.tabId === id);
      if (at < 0) phoneNav.push({ name: "panel", tabId: id });
      else if (at < routes.length - 1 && routes.slice(at + 1).every(isPanel)) phoneNav.setRoutes(routes.slice(0, at + 1));
    });
  });
  let lastSettings = untracked(settingsRequest);
  effect(() => {
    const request = settingsRequest();
    if (!request || request === lastSettings) return;
    lastSettings = request;
    untracked(() => {
      phoneDrawerOpen.set(false);
      const routes = phoneNav.routes();
      const base = routes.filter((route) => route.name !== "settings-section");
      if (!request.section) {
        if (base.length < routes.length) phoneNav.setRoutes(base);
        return;
      }
      if (isAdvancedSettingsSection(request.section)) {
        const hasAdvanced = routes.some((route) => route.name === "settings-section" && route.section === "advanced");
        const prefix = hasAdvanced ? [...base, { name: "settings-section" as const, section: "advanced" as const }] : base;
        phoneNav.setRoutes([...prefix, { name: "settings-section", section: request.section }]);
        return;
      }
      phoneNav.setRoutes([...base, { name: "settings-section", section: request.section }]);
    });
  });
}
