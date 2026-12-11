CREATE TABLE `secret_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`name` text NOT NULL,
	`sessionId` text NOT NULL,
	`projectId` text,
	`machineId` text,
	`outcome` text NOT NULL,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `secret_audit_team_created_idx` ON `secret_audit` (`teamId`,`createdAt`);
--> statement-breakpoint
CREATE INDEX `secret_audit_session_idx` ON `secret_audit` (`sessionId`);
