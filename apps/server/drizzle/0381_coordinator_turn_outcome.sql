CREATE TABLE `coordinator_turn_outcome` (
	`turnId` text PRIMARY KEY NOT NULL,
	`threadId` text NOT NULL,
	`kind` text NOT NULL,
	`text` text,
	`reason` text,
	`evidence` text,
	`verificationState` text,
	`dedupeKey` text,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `coordinator_turn_outcome_thread_idx` ON `coordinator_turn_outcome` (`threadId`,`createdAt`);--> statement-breakpoint
CREATE UNIQUE INDEX `coordinator_turn_outcome_dedupe_idx` ON `coordinator_turn_outcome` (`threadId`,`dedupeKey`) WHERE "coordinator_turn_outcome"."dedupeKey" is not null;