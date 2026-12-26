PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_team` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`createdAt` integer NOT NULL,
	`plan` text DEFAULT 'free' NOT NULL,
	`avatarStyle` text,
	`defaultMachineId` text,
	`providerOrder` text,
	`subscriptionModels` text,
	`accountSwitchRunningSessions` text DEFAULT 'ask' NOT NULL,
	`automaticAccountSwitching` integer DEFAULT true NOT NULL,
	`desiredHarnessVersions` text,
	`agentToolGroups` text,
	`gitBranchPrefix` text DEFAULT 'cairn' NOT NULL,
	`gitAutoFixNewPrs` integer DEFAULT true NOT NULL,
	`gitAutoArchiveMerged` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_team`("id", "name", "createdAt", "plan", "avatarStyle", "defaultMachineId", "providerOrder", "subscriptionModels", "accountSwitchRunningSessions", "automaticAccountSwitching", "desiredHarnessVersions", "agentToolGroups", "gitBranchPrefix", "gitAutoFixNewPrs", "gitAutoArchiveMerged") SELECT "id", "name", "createdAt", "plan", "avatarStyle", "defaultMachineId", "providerOrder", "subscriptionModels", "accountSwitchRunningSessions", "automaticAccountSwitching", "desiredHarnessVersions", "agentToolGroups", "gitBranchPrefix", "gitAutoFixNewPrs", "gitAutoArchiveMerged" FROM `team`;--> statement-breakpoint
DROP TABLE `team`;--> statement-breakpoint
ALTER TABLE `__new_team` RENAME TO `team`;--> statement-breakpoint
PRAGMA foreign_keys=ON;