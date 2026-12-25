import { t } from "../i18n";
import { type Cadence, DEFAULT_CADENCE, EVERY_DAY, WEEKDAYS } from "../lib/automation-cadence";

export type AutomationGroup = "code" | "work" | "local";

export interface AutomationTemplate {
  id: string;
  group: AutomationGroup;
  icon: string;
  readonly title: string;
  readonly prompt: string;
  cadence: Cadence;
}

const at = (hour: number, minute = 0, days: number[] = WEEKDAYS): Cadence => ({ ...DEFAULT_CADENCE, hour, minute, days });
const every = (hours: number, days: number[] = WEEKDAYS): Cadence => ({ ...DEFAULT_CADENCE, every: "hours", hours, days });

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: "main-red",
    group: "code",
    icon: "bug",
    get title() { return t("automationTemplates.mainRed.title"); },
    get prompt() { return t("automationTemplates.mainRed.prompt"); },
    cadence: at(8, 30),
  },
  {
    id: "review-commits",
    group: "code",
    icon: "search",
    get title() { return t("automationTemplates.reviewCommits.title"); },
    get prompt() { return t("automationTemplates.reviewCommits.prompt"); },
    cadence: at(18),
  },
  {
    id: "triage-issues",
    group: "code",
    icon: "list-checks",
    get title() { return t("automationTemplates.triageIssues.title"); },
    get prompt() { return t("automationTemplates.triageIssues.prompt"); },
    cadence: every(1),
  },
  {
    id: "deploy-check",
    group: "code",
    icon: "rocket",
    get title() { return t("automationTemplates.deployCheck.title"); },
    get prompt() { return t("automationTemplates.deployCheck.prompt"); },
    cadence: every(2),
  },
  {
    id: "dependencies",
    group: "code",
    icon: "package",
    get title() { return t("automationTemplates.dependencies.title"); },
    get prompt() { return t("automationTemplates.dependencies.prompt"); },
    cadence: at(10, 0, [1]),
  },
  {
    id: "release-notes",
    group: "code",
    icon: "book-open",
    get title() { return t("automationTemplates.releaseNotes.title"); },
    get prompt() { return t("automationTemplates.releaseNotes.prompt"); },
    cadence: at(15, 0, [5]),
  },
  {
    id: "standup",
    group: "work",
    icon: "list-filter",
    get title() { return t("automationTemplates.standup.title"); },
    get prompt() { return t("automationTemplates.standup.prompt"); },
    cadence: at(9),
  },
  {
    id: "waiting",
    group: "work",
    icon: "bell",
    get title() { return t("automationTemplates.waiting.title"); },
    get prompt() { return t("automationTemplates.waiting.prompt"); },
    cadence: at(17),
  },
  {
    id: "competitors",
    group: "work",
    icon: "compass",
    get title() { return t("automationTemplates.competitors.title"); },
    get prompt() { return t("automationTemplates.competitors.prompt"); },
    cadence: at(10, 0, [1]),
  },
  {
    id: "downloads",
    group: "local",
    icon: "folder",
    get title() { return t("automationTemplates.downloads.title"); },
    get prompt() { return t("automationTemplates.downloads.prompt"); },
    cadence: at(18, 0, EVERY_DAY),
  },
  {
    id: "disk",
    group: "local",
    icon: "hard-drive",
    get title() { return t("automationTemplates.disk.title"); },
    get prompt() { return t("automationTemplates.disk.prompt"); },
    cadence: at(16, 0, [5]),
  },
];
