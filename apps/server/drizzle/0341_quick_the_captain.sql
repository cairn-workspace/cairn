CREATE TABLE `team_global_instructions` (
	`teamId` text PRIMARY KEY NOT NULL,
	`content` text,
	`contentHash` text,
	`updatedAt` integer,
	`updatedByMachineId` text,
	`conflicts` text DEFAULT '[]' NOT NULL,
	`forceApplyMachineIds` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `machine` ADD `syncHealth` text;