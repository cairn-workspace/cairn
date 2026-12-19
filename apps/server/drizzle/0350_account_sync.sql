CREATE TABLE `account_sync` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`vendor` text NOT NULL,
	`identityKey` text NOT NULL,
	`sourceMachineId` text NOT NULL,
	`accountId` text NOT NULL,
	`auto` integer DEFAULT false NOT NULL,
	`sourceHoldsToken` integer DEFAULT false NOT NULL,
	`targets` text DEFAULT '[]' NOT NULL,
	`excludedMachineIds` text DEFAULT '[]' NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_sync_team_identity_idx` ON `account_sync` (`teamId`,`vendor`,`identityKey`);