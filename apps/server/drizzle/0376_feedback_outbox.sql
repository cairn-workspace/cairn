CREATE TABLE `feedback_report` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`fingerprint` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`payload` text NOT NULL,
	`issueUrl` text,
	`issueNumber` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`nextAttemptAt` integer,
	`leaseUntil` integer,
	`lastError` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	`sentAt` integer,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "feedback_report_status_check" CHECK("feedback_report"."status" in ('queued', 'sent', 'rejected'))
);
--> statement-breakpoint
CREATE INDEX `feedback_report_status_next_attempt_idx` ON `feedback_report` (`status`,`nextAttemptAt`);--> statement-breakpoint
CREATE INDEX `feedback_report_team_idx` ON `feedback_report` (`teamId`,`createdAt`);