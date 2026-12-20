CREATE TABLE `artifact_note` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`userId` text NOT NULL,
	`scopeKey` text NOT NULL,
	`fileName` text NOT NULL,
	`versionLabel` text,
	`n` integer NOT NULL,
	`anchor` text NOT NULL,
	`body` text NOT NULL,
	`token` text NOT NULL,
	`attachmentKey` text NOT NULL,
	`route` text NOT NULL,
	`createdAt` integer NOT NULL,
	`sentAt` integer,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `artifact_note_owner_idx` ON `artifact_note` (`teamId`,`userId`);