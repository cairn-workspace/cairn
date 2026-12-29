CREATE TABLE `coordinator_turn_outcome` (
	`turnId` text PRIMARY KEY NOT NULL,
	`threadId` text NOT NULL,
	`kind` text NOT NULL,
	`text` text,
	`reason` text,
	`evidence` text,
	`verificationState` text,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `coordinator_turn_outcome_thread_idx` ON `coordinator_turn_outcome` (`threadId`,`createdAt`);