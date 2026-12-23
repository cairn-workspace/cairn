CREATE TABLE `worker_usage_minute` (
	`sessionId` text NOT NULL,
	`model` text NOT NULL,
	`accountId` text NOT NULL,
	`minuteAt` integer NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cacheRead` integer NOT NULL,
	`cacheWrite` integer NOT NULL,
	PRIMARY KEY(`sessionId`, `model`, `accountId`, `minuteAt`),
	FOREIGN KEY (`sessionId`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `worker_usage_minute_at_idx` ON `worker_usage_minute` (`minuteAt`);