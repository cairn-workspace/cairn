import { expect, test } from "nsh/test";
import * as appStore from "../src/store/app-store";
import * as machinesStore from "../src/store/app-store/machines";
import * as mainTaskStore from "../src/store/app-store/main-task";
import * as modelsStore from "../src/store/app-store/models";
import * as oarStreamsStore from "../src/store/app-store/oar-streams";
import * as panelsStore from "../src/store/app-store/panels";
import * as projectsStore from "../src/store/app-store/projects";
import * as hostConnectionStore from "../src/store/app-store/host-connection";
import * as sessionActionsStore from "../src/store/app-store/session-actions";
import * as sessionAttachmentsStore from "../src/store/app-store/session-attachments";
import * as sessionMessagesStore from "../src/store/app-store/session-messages";
import * as sessionsStore from "../src/store/app-store/sessions";
import * as settingsStore from "../src/store/app-store/settings";
import * as stateStore from "../src/store/app-store/state";
import * as topModelsStore from "../src/store/app-store/top-models";
import * as uiStateStore from "../src/store/app-store/ui-state";

test("app-store facade re-exports the exact same signal and action instances from domain submodules", () => {
  expect(appStore.hostConfig).toBe(stateStore.hostConfig);
  expect(appStore.bootstrapData).toBe(stateStore.bootstrapData);
  expect(appStore.activeView).toBe(stateStore.activeView);
  expect(appStore.messages).toBe(stateStore.messages);
  expect(appStore.oarRecords).toBe(mainTaskStore.oarRecords);
  expect(appStore.toggleSidebar).toBe(uiStateStore.toggleSidebar);
  expect(appStore.ZOOM_STEPS).toBe(uiStateStore.ZOOM_STEPS);
  expect(appStore.modelCatalog).toBe(modelsStore.modelCatalog);
  expect(appStore.organizingTopModels).toBe(topModelsStore.organizingTopModels);
  expect(appStore.toggleFavoriteModel).toBe(topModelsStore.toggleFavoriteModel);
  expect(appStore.triggerOrganizeFavoriteModels).toBe(topModelsStore.triggerOrganizeFavoriteModels);
  expect(appStore.SERVER_HOST_ID).toBe(machinesStore.SERVER_HOST_ID);
  expect(appStore.accountLogin).toBe(machinesStore.accountLogin);
  expect(appStore.coordinatorRecords).toBe(oarStreamsStore.coordinatorRecords);
  expect(appStore.loadEarlierRecords).toBe(mainTaskStore.loadEarlierRecords);
  expect(appStore.loadSchedules).toBe(settingsStore.loadSchedules);
  expect(appStore.openSettings).toBe(settingsStore.openSettings);
  expect(appStore.DEFAULT_PROJECT_GROUP).toBe(projectsStore.DEFAULT_PROJECT_GROUP);
  expect(appStore.groupedProjects).toBe(projectsStore.groupedProjects);
  expect(appStore.RIGHT_TAB_LABELS).toBe(panelsStore.RIGHT_TAB_LABELS);
  expect(appStore.outputs).toBe(panelsStore.outputs);
  expect(appStore.selectView).toBe(sessionsStore.selectView);
  expect(appStore.refreshBootstrapQuiet).toBe(sessionsStore.refreshBootstrapQuiet);
  expect(appStore.runTodoAction).toBe(sessionActionsStore.runTodoAction);
  expect(appStore.pickAndUploadFiles).toBe(sessionAttachmentsStore.pickAndUploadFiles);
  expect(appStore.submitMessage).toBe(sessionMessagesStore.submitMessage);
  expect(appStore.connectAndBootstrap).toBe(hostConnectionStore.connectAndBootstrap);
});

test("app-store preserves public signals, computed values, and domain actions", () => {
  const requiredSignals = [
    "hostConfig",
    "connectionState",
    "bootstrapData",
    "activeView",
    "messages",
    "oarRecords",
    "coordinatorRecords",
    "rightTabs",
    "outputs",
    "projectOrder",
    "accountLogin",
    "schedules",
    "sidebarOpen",
    "foldedProjects",
    "foldedGroups",
    "appZoom",
    "coordinatorDraft",
    "pendingMachineEnrollments",
    "activePendingEnrollment",
  ] as const;

  for (const key of requiredSignals) {
    expect(typeof appStore[key]).toBe("function");
  }

  expect(appStore.DEFAULT_PROJECT_GROUP).toBe("项目");
  expect(appStore.SERVER_HOST_ID).toBe("server");
  expect(appStore.ZOOM_STEPS.length).toBeGreaterThan(0);
  expect(appStore.RIGHT_TAB_LABELS.tasks).toBe("任务");
  expect(appStore.viewKeyOf({ kind: "coordinator" })).toBe("coord");
  expect(appStore.viewKeyOf({ kind: "project", projectId: "p1" })).toBe("p:p1");
  expect(appStore.viewKeyOf({ kind: "worker", todoId: "t1" })).toBe("w:t1");

  const initialSidebar = appStore.sidebarOpen();
  appStore.toggleSidebar();
  expect(appStore.sidebarOpen()).toBe(!initialSidebar);
  appStore.toggleSidebar();
  expect(appStore.sidebarOpen()).toBe(initialSidebar);

  appStore.toggleProjectFold("proj-1");
  expect(appStore.foldedProjects()["proj-1"]).toBe(true);
  appStore.toggleProjectFold("proj-1");
  expect(appStore.foldedProjects()["proj-1"]).toBe(false);

  appStore.toggleGroupFold("group-1");
  expect(appStore.foldedGroups()["group-1"]).toBe(true);
  appStore.toggleGroupFold("group-1");
  expect(appStore.foldedGroups()["group-1"]).toBe(false);
});
