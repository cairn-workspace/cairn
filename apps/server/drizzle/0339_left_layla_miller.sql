ALTER TABLE `mcp_connector` ADD `scope` text DEFAULT 'global' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `projectId` text;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `machineIds` text;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `origin` text DEFAULT 'cairn' NOT NULL;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `sourceHarness` text;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `sourceMachineId` text;--> statement-breakpoint
ALTER TABLE `mcp_connector` ADD `machineAvailability` text;--> statement-breakpoint
ALTER TABLE `skill_state` ADD `enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `skill_state` ADD `origin` text DEFAULT 'cairn' NOT NULL;--> statement-breakpoint
ALTER TABLE `skill_state` ADD `sourceHarness` text;--> statement-breakpoint
ALTER TABLE `skill_state` ADD `sourceMachineId` text;--> statement-breakpoint
ALTER TABLE `skill_state` ADD `machineIds` text;